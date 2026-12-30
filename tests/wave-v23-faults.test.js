#!/usr/bin/env node
/**
 * T1249-VANT-BY8Y4 wave v23 fault injection and recovery pins.
 *
 * Five bad conditions, each with an action in the error, no loss of unrelated
 * data, and a recovery command:
 *
 *   F1  full disk (ENOSPC) on brain.write names the disk problem and the fix,
 *       keeps other notes and leaves no new target/temp, then the next write lands.
 *   F2  full disk (ENOSPC) on semantic Memory.remember answers persisted:false,
 *       leaves the old memory file byte-identical, then the retry merges both rows.
 *   F3  read-only brain folder (chmod 0555) refuses with EACCES + chmod guidance,
 *       keeps other notes, then the write succeeds after chmod 0755.
 *   F4  wrong permissions (chmod 000 file) refuses instead of replacing the file
 *       by rename, keeps its old bytes, then the write succeeds after chmod 0600.
 *   F5  corrupt memory file: health reports it with the repair command, health
 *       --sweep quarantines the exact bytes as .corrupt-<ts>, and the next
 *       remember starts a clean valid store; a direct remember also preserves
 *       the corrupt bytes before rebuilding.
 *   F6  process killed mid-write: the old memory file stays intact, health
 *       reports the stranded temp, --sweep removes it, and the next remember
 *       keeps the old row and adds the new one.
 *   F7  primitives.atomicWriteFile under ENOSPC names the fix, cleans its temp,
 *       keeps the old file, and the next write lands.
 *   F8  FileStorage.write over a chmod-000 file refuses with guidance and keeps
 *       the old bytes; the next write after chmod succeeds.
 *   F9  CLI `vant remember --json` on an ENOSPC state write exits 1 with an
 *       actionable error (not ok:true), keeps the old store intact, and the
 *       next invocation stores and recalls the value.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v23-faults.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HEALTH = path.join(ROOT, 'bin', 'health.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v23-faults-'));
const dirs = [];

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function freshBrain(tag) {
    const dir = path.join(TMP, tag);
    const brain = 'v23fault' + tag.replace(/[^a-z0-9]/gi, '');
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'private', brain, 'memory'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', brain), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: brain, stack: [brain], mode: 'dual' }));
    return {
        dir,
        brain,
        root: path.join(dir, 'models', 'private', brain),
        memory: path.join(dir, 'models', 'private', brain, 'memory'),
        notes: path.join(dir, 'models', 'private', brain, 'notes')
    };
}

function childEnv(fx) {
    const env = Object.assign({}, process.env);
    for (const k of [
        'VANT_BRAIN', 'VANT_BRAIN_SOURCE', 'VANT_BRAIN_STRICT', 'VANT_STORAGE_KEY',
        'VANT_STORAGE_ENCRYPT', 'VANT_STORAGE_MIRROR', 'VANT_TOKEN_SECRET',
        'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_HEAD_REQUIRE_DEDICATED',
        'VANT_MEMORY_REQUIRE_EXPECT_REV', 'VANT_WAL', 'VANT_MESH_SECRET'
    ]) delete env[k];
    return Object.assign(env, {
        HOME: path.join(fx.dir, 'home'),
        TMPDIR: fx.dir,
        TMP: fx.dir,
        TEMP: fx.dir,
        VANT_BRAIN: fx.brain,
        VANT_GATE_STRICT: '0',
        VANT_GATE_QUIET: '1'
    });
}

function runLib(fx, code, preload = '') {
    const file = path.join(fx.dir, 'runner-' + Math.random().toString(36).slice(2) + '.js');
    fs.writeFileSync(file, (preload ? preload + '\n' : '') + code);
    const r = spawnSync(process.execPath, [file], {
        cwd: fx.dir,
        env: childEnv(fx),
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    return {
        status: r.status,
        signal: r.signal,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function sentinel(out, tag) {
    const line = String(out || '').split('\n').filter((l) => l.startsWith(tag + '=')).pop();
    assert.ok(line, 'missing ' + tag + ' sentinel: ' + String(out).slice(-300));
    return JSON.parse(line.slice(tag.length + 1));
}

function runHealth(fx, args) {
    const r = spawnSync(process.execPath, [HEALTH, ...args], {
        cwd: fx.dir,
        env: childEnv(fx),
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL'
    });
    let report = null;
    if (args.includes('--json')) {
        try { report = JSON.parse(r.stdout); } catch (e) { report = null; }
    }
    return {
        status: r.status,
        stdout: String(r.stdout || ''),
        stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || ''),
        report,
        check: (id) => report && Array.isArray(report.checks)
            ? report.checks.find((c) => c.id === id) : null
    };
}

function readNote(fx, name) {
    return fs.readFileSync(path.join(fx.notes, name + '.md'), 'utf8');
}

function makeNote(fx, name, text) {
    fs.mkdirSync(fx.notes, { recursive: true });
    fs.writeFileSync(path.join(fx.notes, name + '.md'), text);
}

function runCli(fx, args, extraEnv = {}) {
    const env = Object.assign(childEnv(fx), extraEnv);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: fx.dir, env, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL'
    });
    return {
        status: r.status, signal: r.signal,
        stdout: String(r.stdout || ''), stderr: String(r.stderr || ''),
        out: String(r.stdout || '') + String(r.stderr || '')
    };
}

function evidenceFiles(fx) {
    return fs.readdirSync(fx.memory).filter((f) => f.startsWith('experiences.md.corrupt-'));
}

console.log('\nT1249-VANT-BY8Y4 wave v23 fault injection and recovery pins\n');

try {
    // ---------------------------------------------------------------- F1 ---
    check('F1 ENOSPC on brain.write names the fix, keeps other notes and recovers', () => {
        const fx = freshBrain('f1');
        makeNote(fx, 'other', 'keep-me');
        const preload = `
            const fs = require('fs');
            const origW = fs.writeFileSync;
            fs.writeFileSync = function (target, ...rest) {
                const s = String(target).replace(/\\\\/g, '/');
                if (s.includes('notes/target.md')) {
                    const e = new Error('ENOSPC: no space left on device, write');
                    e.code = 'ENOSPC';
                    throw e;
                }
                return origW.call(fs, target, ...rest);
            };
        `;
        const fail = runLib(fx, `
            (async () => {
                const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                try {
                    const r = await brain.write('notes', 'target', 'new');
                    console.log('RES=' + JSON.stringify({ ok: true, r }));
                } catch (e) {
                    console.log('RES=' + JSON.stringify({ ok: false, code: e.code, name: e.name, message: e.message }));
                }
            })().catch((e) => { console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message })); });
        `, preload);
        const res = sentinel(fail.out, 'RES');
        assert.strictEqual(res.ok, false, 'brain.write answered success on ENOSPC: ' + JSON.stringify(res));
        assert.ok(/ENOSPC/.test(String(res.code)) || /ENOSPC|no space left/i.test(String(res.message)), 'ENOSPC not named: ' + JSON.stringify(res));
        assert.ok(/What to do:/i.test(res.message) && /free disk space/i.test(res.message), 'no disk-space action in message: ' + res.message);
        assert.strictEqual(readNote(fx, 'other'), 'keep-me', 'unrelated note changed on ENOSPC');
        assert.strictEqual(fs.existsSync(path.join(fx.notes, 'target.md')), false, 'target existed after failed write');
        assert.deepStrictEqual(fs.readdirSync(fx.notes).sort(), ['other.md'], 'failed write left debris: ' + JSON.stringify(fs.readdirSync(fx.notes)));

        const recover = runLib(fx, `
            (async () => {
                const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                const r = await brain.write('notes', 'target', 'new');
                console.log('RES=' + JSON.stringify({ ok: true, r }));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message })); });
        `);
        const rec = sentinel(recover.out, 'RES');
        assert.strictEqual(rec.ok, true, 'retry after disk recovery failed: ' + JSON.stringify(rec));
        assert.strictEqual(readNote(fx, 'target'), 'new', 'retry did not land');
        assert.strictEqual(readNote(fx, 'other'), 'keep-me', 'unrelated note lost after retry');
    });

    // ---------------------------------------------------------------- F2 ---
    check('F2 ENOSPC on Memory.remember answers persisted:false, keeps old bytes and merges on retry', () => {
        const fx = freshBrain('f2');
        const first = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('oldtype', { v: 1 });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        const firstRes = sentinel(first.out, 'RES');
        assert.strictEqual(firstRes.persisted, true, 'seed remember failed: ' + JSON.stringify(firstRes));
        const memFile = path.join(fx.memory, 'experiences.md');
        const before = fs.readFileSync(memFile, 'utf8');

        const preload = `
            const fs = require('fs');
            const origW = fs.writeFileSync;
            fs.writeFileSync = function (target, ...rest) {
                const s = String(target).replace(/\\\\/g, '/');
                if (s.includes('memory/experiences.md')) {
                    const e = new Error('ENOSPC: no space left on device, write');
                    e.code = 'ENOSPC';
                    throw e;
                }
                return origW.call(fs, target, ...rest);
            };
        `;
        const fail = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('newtype', { v: 2 });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `, preload);
        const failRes = sentinel(fail.out, 'RES');
        assert.strictEqual(failRes.remembered, true, 'in-memory remember should still answer: ' + JSON.stringify(failRes));
        assert.strictEqual(failRes.persisted, false, 'failed ENOSPC save was reported durable: ' + JSON.stringify(failRes));
        assert.ok(/ENOSPC/.test(String(failRes.persistError || '')), 'persistError did not name ENOSPC: ' + JSON.stringify(failRes));
        assert.strictEqual(fs.readFileSync(memFile, 'utf8'), before, 'old memory bytes changed on ENOSPC');

        const retry = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('newtype', { v: 2 });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        const retryRes = sentinel(retry.out, 'RES');
        assert.strictEqual(retryRes.persisted, true, 'retry remember failed: ' + JSON.stringify(retryRes));
        const after = JSON.parse(fs.readFileSync(memFile, 'utf8'));
        const types = after.experiences.map((x) => x.type).sort();
        assert.deepStrictEqual(types, ['newtype', 'oldtype'], 'retry lost a row: ' + JSON.stringify(types));
    });

    // ---------------------------------------------------------------- F3 ---
    check('F3 read-only brain folder refuses with chmod guidance, keeps data and recovers', () => {
        const fx = freshBrain('f3');
        makeNote(fx, 'other', 'keep-ro');
        fs.chmodSync(fx.notes, 0o555);
        let res;
        try {
            const fail = runLib(fx, `
                (async () => {
                    const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                    try {
                        const r = await brain.write('notes', 'ro', 'x');
                        console.log('RES=' + JSON.stringify({ ok: true, r }));
                    } catch (e) {
                        console.log('RES=' + JSON.stringify({ ok: false, code: e.code, name: e.name, message: e.message }));
                    }
                })();
            `);
            res = sentinel(fail.out, 'RES');
        } finally {
            fs.chmodSync(fx.notes, 0o755);
        }
        assert.strictEqual(res.ok, false, 'read-only folder write succeeded: ' + JSON.stringify(res));
        assert.ok(/EACCES|EROFS/.test(String(res.code || res.message)), 'permission code missing: ' + JSON.stringify(res));
        assert.ok(/What to do:/i.test(res.message) && /chmod|permission/i.test(res.message), 'no permission action in message: ' + res.message);
        assert.strictEqual(fs.existsSync(path.join(fx.notes, 'ro.md')), false, 'file landed in read-only folder');
        assert.strictEqual(readNote(fx, 'other'), 'keep-ro', 'other note changed on read-only failure');

        const recover = runLib(fx, `
            (async () => {
                const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                const r = await brain.write('notes', 'ro', 'x');
                console.log('RES=' + JSON.stringify({ ok: true, r }));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message })); });
        `);
        const rec = sentinel(recover.out, 'RES');
        assert.strictEqual(rec.ok, true, 'write after chmod failed: ' + JSON.stringify(rec));
        assert.strictEqual(readNote(fx, 'ro'), 'x');
        assert.strictEqual(readNote(fx, 'other'), 'keep-ro');
    });

    // ---------------------------------------------------------------- F4 ---
    check('F4 chmod-000 target refuses instead of replacing old bytes, then recovers', () => {
        const fx = freshBrain('f4');
        makeNote(fx, 'secret', 'old-secret');
        makeNote(fx, 'other', 'keep-f4');
        const target = path.join(fx.notes, 'secret.md');
        fs.chmodSync(target, 0o000);
        let res;
        try {
            const fail = runLib(fx, `
                (async () => {
                    const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                    try {
                        const r = await brain.write('notes', 'secret', 'new');
                        console.log('RES=' + JSON.stringify({ ok: true, r }));
                    } catch (e) {
                        console.log('RES=' + JSON.stringify({ ok: false, code: e.code, name: e.name, message: e.message }));
                    }
                })();
            `);
            res = sentinel(fail.out, 'RES');
        } finally {
            fs.chmodSync(target, 0o600);
        }
        assert.strictEqual(res.ok, false, 'chmod-000 target was replaced: ' + JSON.stringify(res));
        assert.ok(/EACCES|EPERM/.test(String(res.code || res.message)), 'permission code missing: ' + JSON.stringify(res));
        assert.ok(/What to do:/i.test(res.message) && /chmod u\+rw/i.test(res.message), 'no chmod action in message: ' + res.message);
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'old-secret', 'old target bytes were overwritten');
        assert.strictEqual(readNote(fx, 'other'), 'keep-f4');

        const recover = runLib(fx, `
            (async () => {
                const brain = require(${JSON.stringify(path.join(ROOT, 'lib', 'brain'))});
                const r = await brain.write('notes', 'secret', 'new');
                console.log('RES=' + JSON.stringify({ ok: true, r }));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message })); });
        `);
        const rec = sentinel(recover.out, 'RES');
        assert.strictEqual(rec.ok, true, 'write after chmod failed: ' + JSON.stringify(rec));
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
        assert.strictEqual(readNote(fx, 'other'), 'keep-f4');
    });

    // ---------------------------------------------------------------- F5 ---
    check('F5 corrupt memory file: health names the repair, --sweep quarantines exact bytes, next remember is clean', () => {
        const fx = freshBrain('f5');
        makeNote(fx, 'keep', 'keep-f5');
        const memFile = path.join(fx.memory, 'experiences.md');
        const corrupt = '{"experiences":[{"id":"torn","type":"x"'; // deliberately torn JSON
        fs.writeFileSync(memFile, corrupt);

        const h1 = runHealth(fx, ['--json']);
        assert.ok(h1.report, 'health --json did not return JSON: ' + h1.out.slice(0, 300));
        const row1 = h1.check('memory-integrity');
        assert.ok(row1, 'health has no memory-integrity row');
        assert.strictEqual(row1.status, 'fail', 'corrupt memory not a fail row: ' + JSON.stringify(row1));
        assert.ok(/corrupt/i.test(row1.detail), 'detail does not say corrupt: ' + row1.detail);
        assert.ok(/vant health --sweep/i.test(row1.detail), 'detail missing repair command: ' + row1.detail);
        assert.ok(/\.corrupt-/.test(row1.detail), 'detail missing evidence name: ' + row1.detail);
        assert.strictEqual(fs.readFileSync(memFile, 'utf8'), corrupt, 'read-only health changed the corrupt file');
        assert.deepStrictEqual(evidenceFiles(fx), [], 'read-only health created evidence');

        const h2 = runHealth(fx, ['--sweep', '--json']);
        assert.ok(h2.report, 'health --sweep --json did not return JSON: ' + h2.out.slice(0, 300));
        const row2 = h2.check('memory-integrity');
        assert.ok(row2, 'sweep health has no memory-integrity row');
        assert.ok(['warn', 'ok'].includes(row2.status), 'sweep did not resolve memory row: ' + JSON.stringify(row2));
        const ev = evidenceFiles(fx);
        assert.strictEqual(ev.length, 1, 'expected one evidence copy, got ' + JSON.stringify(ev));
        assert.strictEqual(fs.readFileSync(path.join(fx.memory, ev[0]), 'utf8'), corrupt, 'evidence bytes differ from corrupt bytes');
        assert.strictEqual(fs.existsSync(memFile), false, 'corrupt file still at the live path after sweep');
        assert.strictEqual(readNote(fx, 'keep'), 'keep-f5');

        const recover = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('fresh', { ok: true });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        const rec = sentinel(recover.out, 'RES');
        assert.strictEqual(rec.persisted, true, 'remember after quarantine failed: ' + JSON.stringify(rec));
        const parsed = JSON.parse(fs.readFileSync(memFile, 'utf8'));
        assert.strictEqual(parsed.experiences.length, 1, 'new memory store wrong row count');
        assert.strictEqual(parsed.experiences[0].type, 'fresh');
        assert.strictEqual(fs.readFileSync(path.join(fx.memory, ev[0]), 'utf8'), corrupt, 'evidence changed after new remember');

        // Direct write without health sweep still preserves the bad bytes.
        const fx2 = freshBrain('f5b');
        fs.writeFileSync(path.join(fx2.memory, 'experiences.md'), corrupt);
        const direct = runLib(fx2, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('fresh', { ok: true });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        const dr = sentinel(direct.out, 'RES');
        assert.strictEqual(dr.persisted, true, 'direct remember on corrupt file failed: ' + JSON.stringify(dr));
        const ev2 = evidenceFiles(fx2);
        assert.strictEqual(ev2.length, 1, 'direct remember did not keep corrupt evidence: ' + JSON.stringify(ev2));
        assert.strictEqual(fs.readFileSync(path.join(fx2.memory, ev2[0]), 'utf8'), corrupt, 'direct remember evidence bytes differ');
        JSON.parse(fs.readFileSync(path.join(fx2.memory, 'experiences.md'), 'utf8'));
    });

    // ---------------------------------------------------------------- F6 ---
    check('F6 process killed mid-write keeps old memory intact; health --sweep cleans temp and next remember merges', () => {
        const fx = freshBrain('f6');
        const memFile = path.join(fx.memory, 'experiences.md');
        const seed = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('oldtype', { v: 1 });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        assert.strictEqual(sentinel(seed.out, 'RES').persisted, true, 'seed failed');
        const before = fs.readFileSync(memFile, 'utf8');

        const killed = runLib(fx, `
            const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
            new Memory().remember('killed', { v: 2 });
        `, `
            const fs = require('fs');
            const origW = fs.writeFileSync;
            fs.writeFileSync = function (target, data, ...rest) {
                const s = String(target).replace(/\\\\/g, '/');
                if (s.includes('memory/experiences.md.') && !global.__killed) {
                    global.__killed = true;
                    fs.writeFileSync = origW;
                    origW(target, String(data).slice(0, 9), ...rest);
                    process.kill(process.pid, 'SIGKILL');
                }
                return origW.call(fs, target, data, ...rest);
            };
        `);
        assert.ok(killed.signal === 'SIGKILL' || killed.status === null, 'child was not killed mid-write: ' + JSON.stringify({ status: killed.status, signal: killed.signal, out: killed.out.slice(-200) }));
        assert.strictEqual(fs.readFileSync(memFile, 'utf8'), before, 'final memory file changed after mid-write kill');
        const debris = fs.readdirSync(fx.memory).filter((f) => f.startsWith('experiences.md.') && !f.includes('.corrupt-'));
        assert.strictEqual(debris.length, 1, 'expected one stranded temp, got ' + JSON.stringify(debris));
        const tempPath = path.join(fx.memory, debris[0]);
        const oldTime = new Date(Date.now() - 5 * 60 * 1000);
        fs.utimesSync(tempPath, oldTime, oldTime);

        const h1 = runHealth(fx, ['--json']);
        const row1 = h1.check('debris');
        assert.ok(row1 && row1.status === 'warn', 'stranded temp not reported: ' + JSON.stringify(row1));
        assert.ok(/vant health --sweep/.test(row1.detail), 'debris detail lacks repair command: ' + row1.detail);
        assert.strictEqual(fs.readFileSync(memFile, 'utf8'), before, 'health json changed memory file');

        const h2 = runHealth(fx, ['--sweep', '--json']);
        const row2 = h2.check('debris');
        assert.ok(row2 && row2.status === 'ok' && /swept 1/.test(row2.detail), 'health --sweep did not remove debris: ' + JSON.stringify(row2));
        assert.strictEqual(fs.existsSync(tempPath), false, 'stranded temp survived --sweep');
        assert.strictEqual(fs.readFileSync(memFile, 'utf8'), before, 'sweep changed the live memory file');

        const after = runLib(fx, `
            (async () => {
                const { Memory } = require(${JSON.stringify(path.join(ROOT, 'lib', 'memory'))});
                const m = new Memory();
                const r = await m.remember('after', { v: 3 });
                console.log('RES=' + JSON.stringify(r));
            })().catch((e) => { console.log('RES=' + JSON.stringify({ threw: e.code || String(e), message: e.message })); });
        `);
        const ar = sentinel(after.out, 'RES');
        assert.strictEqual(ar.persisted, true, 'remember after kill/sweep failed: ' + JSON.stringify(ar));
        const rows = JSON.parse(fs.readFileSync(memFile, 'utf8')).experiences.map((x) => x.type).sort();
        assert.deepStrictEqual(rows, ['after', 'oldtype'], 'old row lost after kill recovery: ' + JSON.stringify(rows));
    });

    // ---------------------------------------------------------------- F7 ---
    check('F7 primitives.atomicWriteFile ENOSPC names the fix, cleans temp, keeps old and recovers', () => {
        const fx = freshBrain('f7');
        const dataDir = path.join(fx.dir, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        const target = path.join(dataDir, 'target.txt');
        fs.writeFileSync(target, 'OLD');
        const preload = `
            const fs = require('fs');
            const origOpen = fs.openSync;
            fs.openSync = function (target, ...rest) {
                const s = String(target).replace(/\\\\/g, '/');
                if (s.includes('target.txt.')) {
                    const e = new Error('ENOSPC: no space left on device, open');
                    e.code = 'ENOSPC';
                    throw e;
                }
                return origOpen.call(fs, target, ...rest);
            };
        `;
        const fail = runLib(fx, `
            const primitives = require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))});
            try {
                primitives.atomicWriteFile(${JSON.stringify(target)}, 'NEW');
                console.log('RES=' + JSON.stringify({ ok: true }));
            } catch (e) {
                console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message }));
            }
        `, preload);
        const res = sentinel(fail.out, 'RES');
        assert.strictEqual(res.ok, false, 'atomicWriteFile succeeded on ENOSPC');
        assert.strictEqual(res.code, 'ENOSPC', 'code changed: ' + JSON.stringify(res));
        assert.ok(/What to do:/i.test(res.message) && /free disk space/i.test(res.message), 'no action in atomicWriteFile error: ' + res.message);
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'OLD', 'old file changed on failed atomic write');
        assert.deepStrictEqual(fs.readdirSync(dataDir), ['target.txt'], 'atomicWriteFile left a temp: ' + JSON.stringify(fs.readdirSync(dataDir)));

        const recover = runLib(fx, `
            const primitives = require(${JSON.stringify(path.join(ROOT, 'lib', 'primitives'))});
            primitives.atomicWriteFile(${JSON.stringify(target)}, 'NEW');
            console.log('RES=' + JSON.stringify({ ok: true }));
        `);
        assert.strictEqual(sentinel(recover.out, 'RES').ok, true, 'atomicWriteFile retry failed');
        assert.strictEqual(fs.readFileSync(target, 'utf8'), 'NEW');
    });

    // ---------------------------------------------------------------- F8 ---
    check('F8 FileStorage.write refuses a chmod-000 target with guidance, keeps bytes and recovers', () => {
        const fx = freshBrain('f8');
        const store = path.join(fx.dir, 'models');
        const secure = path.join(store, 'secure.txt');
        const seed = runLib(fx, `
            const Storage = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage'))});
            const s = new Storage.FileStorage({ basePath: ${JSON.stringify(store)} });
            s.write('secure.txt', 'OLD');
            console.log('RES=' + JSON.stringify({ ok: true }));
        `);
        assert.strictEqual(sentinel(seed.out, 'RES').ok, true, 'FileStorage seed failed: ' + seed.out.slice(-200));
        assert.strictEqual(fs.readFileSync(secure, 'utf8'), 'OLD');
        fs.chmodSync(secure, 0o000);
        let res;
        try {
            const fail = runLib(fx, `
                const Storage = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage'))});
                const s = new Storage.FileStorage({ basePath: ${JSON.stringify(store)} });
                try {
                    s.write('secure.txt', 'NEW');
                    console.log('RES=' + JSON.stringify({ ok: true }));
                } catch (e) {
                    console.log('RES=' + JSON.stringify({ ok: false, code: e.code, message: e.message }));
                }
            `);
            res = sentinel(fail.out, 'RES');
        } finally {
            fs.chmodSync(secure, 0o600);
        }
        assert.strictEqual(res.ok, false, 'FileStorage.write replaced a chmod-000 file: ' + JSON.stringify(res));
        assert.ok(/EACCES|EPERM/.test(String(res.code || res.message)), 'permission code missing: ' + JSON.stringify(res));
        assert.ok(/What to do:/i.test(res.message) && /chmod u\+rw/i.test(res.message), 'no chmod action: ' + res.message);
        assert.strictEqual(fs.readFileSync(secure, 'utf8'), 'OLD', 'old FileStorage bytes lost');

        const recover = runLib(fx, `
            const Storage = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage'))});
            const s = new Storage.FileStorage({ basePath: ${JSON.stringify(store)} });
            s.write('secure.txt', 'NEW');
            console.log('RES=' + JSON.stringify({ ok: true }));
        `);
        assert.strictEqual(sentinel(recover.out, 'RES').ok, true, 'FileStorage retry failed');
        assert.strictEqual(fs.readFileSync(secure, 'utf8'), 'NEW');
    });
    // ---------------------------------------------------------------- F9 ---
    check('F9 CLI remember exits 1 and names ENOSPC on a failed state write, then recovers', () => {
        const fx = freshBrain('f9');
        const preload = path.join(fx.dir, 'preload-enospc.js');
        fs.writeFileSync(preload, [
            "const fs = require('fs');",
            "const orig = fs.writeFileSync;",
            "fs.writeFileSync = function (target, ...rest) {",
            "    const s = String(target).replace(/\\\\/g, '/');",
            "    if (s.includes('/state/failcli.json.md.')) {",
            "        const e = new Error('ENOSPC: no space left on device, write');",
            "        e.code = 'ENOSPC';",
            "        throw e;",
            "    }",
            "    return orig.call(fs, target, ...rest);",
            "};",
            ''
        ].join('\n'));
        const fail = runCli(fx, ['remember', 'failcli', 'hello', '--json'], { NODE_OPTIONS: '--require ' + preload });
        assert.strictEqual(fail.status, 1, 'CLI remember exited ' + fail.status + ' on ENOSPC: ' + fail.out.slice(-300));
        let parsed = null;
        try { parsed = JSON.parse(fail.stdout.trim().split('\n').pop()); } catch (e) { parsed = null; }
        assert.ok(parsed && parsed.ok === false && parsed.persisted === false,
            'CLI remember did not report a persisted:false failure: ' + fail.out.slice(-300));
        assert.ok(/ENOSPC/.test(String(parsed.error || '')) && /What to do:/i.test(String(parsed.error || '')) && /free disk space/i.test(String(parsed.error || '')),
            'CLI error lacks ENOSPC guidance: ' + JSON.stringify(parsed));
        assert.ok(!fs.existsSync(path.join(fx.root, 'state', 'failcli.json.md')), 'failed state file exists');

        const retry = runCli(fx, ['remember', 'failcli', 'hello', '--json']);
        assert.strictEqual(retry.status, 0, 'retry CLI remember failed: ' + retry.out.slice(-300));
        const recall = runCli(fx, ['remember', 'failcli', '--json']);
        assert.strictEqual(recall.status, 0, 'recall CLI failed: ' + recall.out.slice(-300));
        let rec = null;
        try { rec = JSON.parse(recall.stdout.trim().split('\n').pop()); } catch (e) { rec = null; }
        assert.ok(rec && rec.ok === true && rec.found === true && rec.value === 'hello',
            'next command did not recover the stored value: ' + recall.out.slice(-300));
    });
} finally {
    for (const dir of dirs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\n=== T1249-VANT-BY8Y4 wave v23 faults: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
