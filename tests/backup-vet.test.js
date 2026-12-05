#!/usr/bin/env node
/**
 * Backup lane pins (round 14c) — the complete once-over of lib/backup.js.
 *
 * Each pin below fails against the pre-fix tree. Run from the repo root with
 * VANT_BRAIN unset:   node tests/backup-vet.test.js
 *
 *   V1  watchdog HORCRUX push to an out-of-tree destination  (was: Path traversal blocked)
 *   V2  a delta is named/labelled non-restorable, and restore() refuses it typed
 *   V3  the delta diffs the PAYLOAD, not the envelope (no wholesale `add`s)
 *   V4  maxBackups ("Max total backups") is enforced, not just declared
 *   V5  an instance with its own backupPath lists ITS dir, not the singleton's
 *   V6  info() answers `valid` for a json artifact (validate() already did)
 *   V7  `vant backup validate|info` exist and carry the verdict in the exit code
 *   V8  two creates in one millisecond do not overwrite each other
 *   CONTROL info() on a 0-byte file is invalid (already true)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, 'models', 'backup');
const SCRATCH = path.join(ROOT, 'tmp', 'agent-backupvet');

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }
function artifactName(id, ts, ext) { return `backup-${id}-${ts}${ext}`; }

async function main() {
    console.log('\n\ud83d\udee1\ufe0f  BACKUP LANE PINS (round 14c)\n');
    fs.mkdirSync(SCRATCH, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const backup = require('../lib/backup');

    // ------------------------------------------------------------------ V1
    await check('V1: watchdog lands a HORCRUX push outside the tree (absolute sink)', async () => {
        // The destination MUST be outside the working tree — that is the whole
        // point of the watchdog (issues #252: bytes survive a repo wipe). /tmp
        // is the OS scratch zone, and _validateWatchdogDestination allows it.
        const dest = path.join(os.tmpdir(), 'vant-backupvet-watchdog');
        rmrf(dest);
        fs.mkdirSync(dest, { recursive: true });
        const inst = backup.getInstance({ activeBrainDestination: dest, activeBrainWatchdog: false });
        inst.config.activeBrainDestination = dest;
        const prevPw = process.env.VANT_BRAIN_PASSWORD;
        process.env.VANT_BRAIN_PASSWORD = 'backupvet-pass';
        try {
            const push = await inst._activeBrainPush();
            assert(push && push.ok === true, 'horcrux push refused: ' + JSON.stringify(push));
            const landed = fs.readdirSync(dest).filter(n => n.endsWith('.svg'));
            assert(landed.length === 1, 'no .svg landed in the durable destination: ' + JSON.stringify(fs.readdirSync(dest)));
            const size = fs.statSync(path.join(dest, landed[0])).size;
            assert(size > 1000, 'landed horcrux is not a real embed (' + size + ' bytes)');
        } finally {
            if (prevPw === undefined) delete process.env.VANT_BRAIN_PASSWORD;
            else process.env.VANT_BRAIN_PASSWORD = prevPw;
            rmrf(dest);
        }
    });

    // ------------------------------------------------------------------ V2
    await check('V2: a delta is labelled non-restorable and restore() refuses it typed', async () => {
        const created = await backup.create({ type: 'incremental', quiet: true });
        assert(created && created.path, 'no delta path: ' + JSON.stringify(created));
        // Resolve the artifact BEFORE any assertion so the finally below can
        // clean it even on the naming check (the pre-fix run stranded a delta
        // in models/backup exactly because this line came later).
        const abs = path.resolve(ROOT, created.path);
        try {
            assert(/\.delta\.json$/i.test(created.path), 'delta is not named .delta.json: ' + created.path);
            assert(created.restorable === false, 'create() did not mark the delta non-restorable');
            const pkg = JSON.parse(fs.readFileSync(abs, 'utf8'));
            assert(pkg.restorable === false, 'package does not declare restorable:false');
            assert('base' in pkg, 'package does not record its base');
            let err = null;
            try { await backup.restore(abs); } catch (e) { err = e; }
            assert(err, 'restore() accepted a delta package');
            assert(err.code === 'E_BACKUP_DELTA_NOT_RESTORABLE',
                'expected the delta refusal, got ' + (err.code || err.message));
            const v = await backup.validate(abs);
            assert(v && v.valid === false && v.restorable === false, 'validate() did not answer the delta shape: ' + JSON.stringify(v));
        } finally {
            rmrf(abs);
        }
    });

    // ------------------------------------------------------------------ V3
    await check('V3: the delta diffs the PAYLOAD (a nothing-changed delta has no adds)', async () => {
        // Base = a full json artifact in the backup dir (pattern-visible, so
        // list() and the delta lane both see it). Then a delta immediately
        // after, against an unchanged corpus: post-fix there are NO `add`s
        // (every key exists on the base); pre-fix the base was the ENVELOPE, so
        // every corpus key read as missing and came back as `{op:'add'}`.
        const stamp = Date.now();
        const baseRel = path.join('models', 'backup', artifactName('vetfull', stamp, '.json'));
        const baseAbs = path.join(ROOT, baseRel);
        const full = await backup.create({ type: 'json', outputPath: baseRel, quiet: true });
        assert(full && full.path, 'base create failed');
        let deltaAbs = null;
        try {
            const d = await backup.create({ type: 'incremental', quiet: true });
            deltaAbs = path.resolve(ROOT, d.path);
            const pkg = JSON.parse(fs.readFileSync(deltaAbs, 'utf8'));
            const keys = Object.keys(pkg.delta || {});
            const adds = keys.filter(k => pkg.delta[k] && pkg.delta[k].op === 'add');
            assert(pkg.base, 'delta did not find the full backup as its base: ' + JSON.stringify(pkg.base));
            assert(adds.length === 0,
                'delta re-added keys that exist on the base (' + adds.length + '/' + keys.length + '): ' + adds.slice(0, 4).join(', '));
        } finally {
            rmrf(baseAbs);
            if (deltaAbs) rmrf(deltaAbs);
        }
    });

    // ------------------------------------------------------------------ V4
    await check('V4: maxBackups is enforced over EVERY artifact, not just a schedule id', async () => {
        const dir = path.join(SCRATCH, 'retention');
        rmrf(dir);
        fs.mkdirSync(dir, { recursive: true });
        const Scheduler = backup.getInstance().constructor;
        const inst = new Scheduler({ backupPath: dir, maxBackups: 2, schedules: [{ id: 'daily', retention: 7 }] });
        const base = Date.now() - 10000;
        for (let i = 0; i < 4; i++) {
            fs.writeFileSync(path.join(dir, artifactName('daily', base + i, '.svg')), 'x'.repeat(64));
        }
        // A create()-style artifact with a non-schedule id — the row the old
        // per-schedule filter never counted.
        fs.writeFileSync(path.join(dir, artifactName('horcrux', base + 50, '.svg')), 'x'.repeat(64));
        try {
            await inst._applyRetention('daily');
            const left = fs.readdirSync(dir).filter(n => /^backup-/.test(n));
            assert(left.length === 2, 'maxBackups:2 left ' + left.length + ' artifacts: ' + left.join(', '));
            assert(left.includes(artifactName('horcrux', base + 50, '.svg')), 'the newest artifact was pruned');
        } finally {
            rmrf(dir);
        }
    });

    // ------------------------------------------------------------------ V5
    await check('V5: an instance lists ITS OWN backup dir', async () => {
        const dir = path.join(SCRATCH, 'own-dir');
        rmrf(dir);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, artifactName('ownid', 1750000000000, '.svg')), 'x'.repeat(32));
        const Scheduler = backup.getInstance().constructor;
        const inst = new Scheduler({ backupPath: dir, maxBackups: 10 });
        try {
            const rows = inst.list();
            assert(rows.some(r => r.id === 'ownid'), 'list() read the singleton dir, not this instance\'s: ' +
                JSON.stringify(rows.map(r => r.id)));
        } finally {
            rmrf(dir);
        }
    });

    // ------------------------------------------------------------------ V6
    await check('V6: info() answers a verdict for a json artifact (agrees with validate)', async () => {
        const rel = path.join('models', 'backup', artifactName('vetinfo', Date.now(), '.json'));
        const abs = path.join(ROOT, rel);
        const made = await backup.create({ type: 'json', outputPath: rel, quiet: true });
        assert(made && made.path, 'create failed');
        try {
            const info = await backup.info(rel);
            const verdict = await backup.validate(rel);
            assert(info.valid === true, 'info() has no valid field for a json backup: ' + JSON.stringify(info));
            assert(verdict.valid !== false, 'validate() disagrees: ' + JSON.stringify(verdict));
            assert(info.restorable !== false, 'a full json backup must be restorable');
        } finally {
            rmrf(abs);
        }
    });

    // ------------------------------------------------------------------ V7
    await check('V7: `vant backup validate|info` exist and carry the verdict in the exit code', async () => {
        const rel = path.join('models', 'backup', artifactName('vetcli', Date.now(), '.json'));
        const abs = path.join(ROOT, rel);
        const made = await backup.create({ type: 'json', outputPath: rel, quiet: true });
        assert(made && made.path, 'create failed');
        const bad = path.join(SCRATCH, 'not-a-backup.json');
        fs.writeFileSync(bad, '{"hello":"world"}');
        const run = (argv) => spawnSync(process.execPath, ['bin/backup.js', ...argv], {
            cwd: ROOT, encoding: 'utf8', timeout: 120000
        });
        try {
            const okV = run(['validate', rel]);
            assert(okV.status === 0, 'validate on a good artifact exited ' + okV.status + ': ' + (okV.stderr || okV.stdout).slice(-160));
            const badV = run(['validate', path.relative(ROOT, bad)]);
            assert(badV.status === 1, 'validate on a non-backup exited ' + badV.status + ' (want 1)');
            const okI = run(['info', rel]);
            assert(okI.status === 0, 'info on a good artifact exited ' + okI.status + ': ' + (okI.stderr || okI.stdout).slice(-160));
            assert(/valid: true/.test(okI.stdout), 'info did not print its verdict: ' + okI.stdout.slice(-200));
        } finally {
            rmrf(abs);
            rmrf(bad);
        }
    });

    // ------------------------------------------------------------------ V8
    await check('V8: two creates in the same millisecond do not overwrite each other', async () => {
        const realNow = Date.now;
        const frozen = realNow();
        Date.now = () => frozen;
        let first = null, second = null;
        try {
            first = await backup.create({ type: 'json', quiet: true });
            second = await backup.create({ type: 'json', quiet: true });
        } finally {
            Date.now = realNow;
        }
        const a = path.resolve(ROOT, first.path);
        const b = path.resolve(ROOT, second.path);
        try {
            assert(a !== b, 'both creates wrote the SAME path (the second replaced the first): ' + first.path);
            assert(fs.existsSync(a) && fs.existsSync(b), 'one of the two artifacts is missing');
        } finally {
            rmrf(a); rmrf(b);
        }
    });

    // ------------------------------------------------------------------ V9
    await check('V9: a wrong password and a damaged file are DIFFERENT verdicts, each with a reason', async () => {
        const rel = path.join('models', 'backup', artifactName('vetv', Date.now(), '.svg'));
        const abs = path.join(ROOT, rel);
        const damaged = path.join(SCRATCH, 'damaged.svg');
        await backup.create({ type: 'horcrux', outputPath: rel, password: 'right-pass', quiet: true });
        try {
            const wrong = await backup.validate(rel, { password: 'wrong-pass' });
            fs.writeFileSync(damaged, fs.readFileSync(abs).slice(0, 2000));
            const broken = await backup.validate(damaged, { password: 'right-pass' });
            assert(wrong.valid === false && broken.valid === false, 'a bad input validated');
            assert(wrong.error, 'wrong-password verdict carries no reason');
            assert(broken.error, 'damaged-file verdict carries no reason');
            assert(wrong.code && broken.code, 'verdicts carry no code: ' + JSON.stringify({ w: wrong.code, b: broken.code }));
            assert(wrong.code !== broken.code,
                'wrong password and damaged file are indistinguishable (' + wrong.code + '): ' + wrong.error + ' / ' + broken.error);
            assert(wrong.code === 'E_BACKUP_PASSWORD', 'password verdict misclassed: ' + wrong.code + ' (' + wrong.error + ')');
            assert(broken.code === 'E_BACKUP_CORRUPT', 'damage verdict misclassed: ' + broken.code + ' (' + broken.error + ')');
        } finally {
            rmrf(abs);
            rmrf(damaged);
        }
    });

    // -------------------------------------------------------------- CONTROL
    await check('CONTROL: info() on a 0-byte file is not valid (was already true)', async () => {
        const empty = path.join(SCRATCH, artifactName('control', Date.now(), '.svg'));
        fs.writeFileSync(empty, '');
        try {
            const info = await backup.info(empty);
            assert(info.valid === false || info.error, 'a 0-byte file read as valid: ' + JSON.stringify(info));
        } finally {
            rmrf(empty);
        }
    });

    rmrf(SCRATCH);
    console.log('\n=== backup lane (round 14c): ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) for (const f of failures) console.log('  FAILED ' + f);
    process.exit(failed > 0 ? 1 : 0);
}

main().then(null, (e) => { console.error('suite crashed:', e && e.stack || e); process.exit(1); });
