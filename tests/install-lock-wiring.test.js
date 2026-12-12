#!/usr/bin/env node
/**
 * The install lock is WIRED INTO the production write entry points (vant#659).
 *
 * THE FINDING this file closes. `lib/install-lock.js` shipped with a header that
 * said, in its own words, that it was not wired into any production entry point.
 * `tests/install-lock.test.js` proved the module works; nothing proved that a
 * real write path ever ASKS it. So an install could produce a perfect lockfile
 * and still let two writers into one models tree.
 *
 * WIRED:
 *   - lib/mcp.js `_executeTool`      every write-class tool (server/REST/MCP)
 *   - lib/migrations.js `migrate({apply:true})` and `rollback()`
 *   - bin/erase.js `--apply`
 *   - bin/lock.js `install`          the operator door the refusal line names
 *
 * DISCRIMINATION. W1, W3, W4, W8 and W9 replace `installLock.acquire` with a
 * refusing stub and drive the REAL entry point: pre-wiring the stub is never
 * consulted, so the migrate applies / the tool writes / erase proceeds. W5 and
 * W6 use a real holder process, so nothing is stubbed at all. W2 and W7 are
 * controls and hold both ways.
 *
 * W1  a refusal from the guard blocks `migrate({apply:true})` with nothing written
 * W2  CONTROL: the same fixture migrates when the guard allows (so W1 is the lock)
 * W3  a refusal blocks `rollback()` with the tree untouched
 * W4  a refusal blocks a write tool at the door; a READ tool still answers
 * W5  a real holder process refuses the door's write and names its pid
 * W6  CONTROL: the read tool still answers while that holder is live
 * W7  CONTROL: nested acquire in one process is re-entrant, and only the outer
 *     release unlinks the lockfile
 * W8  a refusal blocks `vant erase --apply` (rc 1) before erasure runs
 * W9  `vant lock install` names the holder and `--force` reclaims it
 *
 * Run: node tests/install-lock-wiring.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const il = require(path.join(ROOT, 'lib', 'install-lock'));

const results = { passed: 0, failed: 0 };
const dirs = [];
const children = [];
let probeNo = 0;

function report(name, ok, err) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else {
        results.failed++;
        console.log('  ✗ ' + name + ': ' + (err === undefined ? 'assertion failed' : err));
    }
}

// ---------- fixture: a throwaway install (lib/ + the CLIs + a legacy tree) ----------

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-659-wiring-base-'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(BASE, 'lib'), { recursive: true });
fs.mkdirSync(path.join(BASE, 'bin'), { recursive: true });
for (const b of ['migrate.js', 'erase.js', 'lock.js']) {
    fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(BASE, 'bin', b));
}
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(BASE, 'package.json'));

const MARK = 'wiring-' + process.pid + '-' + Date.now();

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-659-wiring-'));
    fs.cpSync(BASE, dir, { recursive: true });
    const w = (rel, body) => {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
    };
    // old-main shape: flat public + private brain, state.json with no stack
    w('models/public/identity.md', '# identity\n\nNAME: legacy user\nMARK: ' + MARK + '\n');
    w('models/public/lessons.md', '# lessons\n\nMARK: ' + MARK + '\n');
    w('models/public/goals.md', '# goals\n');
    w('models/public/boot/start.md', '# start');
    w('models/public/agents/claude.json', '{"name":"claude"}');
    w('models/private/identity.md', '# identity private\n\nMARK: ' + MARK + '\n');
    w('models/private/journal.md', '# private journal\n');
    w('models/private/state/session.json', '{"k":1}');
    w('models/state.json', JSON.stringify({ neurons: { attention: { identity: 0.2 } } }));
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

/** Every file's digest under the tree the migration owns. */
function treeHashes(dir) {
    const out = {};
    const walk = (rel) => {
        const abs = path.join(dir, rel);
        let st;
        try { st = fs.statSync(abs); } catch (e) { return; }
        if (st.isDirectory()) {
            let names = [];
            try { names = fs.readdirSync(abs); } catch (e) { names = []; }
            for (const n of names) walk(path.join(rel, n));
            return;
        }
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    };
    for (const r of ['models', 'storage', '.agent_tmp']) walk(r);
    return out;
}

function spin(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* deliberate short wait */ }
}

const REFUSE_STUB = [
    "const il = require('./lib/install-lock');",
    "il.acquire = () => ({ ok: false, reason: 'held', path: il.lockPath(),",
    "  holder: { pid: 424242, heldMs: 5000, stale: false },",
    "  detail: 'another vant install is using this models directory (pid 424242, held 5s)' });"
].join('\n');

try {
    // ------------------------------------------------------------------ W1 ---
    // The stub is the guard's answer. If migrate does not ask, it migrates and
    // this pin fails on the code AND on the tree diff.
    {
        const dir = fixture();
        const before = treeHashes(dir);
        const r = probe(dir, [
            REFUSE_STUB,
            "const migrations = require('./lib/migrations');",
            '(async () => {',
            '  let code = null, msg = null;',
            '  try { await migrations.migrate({ apply: true }); } catch (e) { code = e.code; msg = e.message; }',
            '  const marker = require("fs").existsSync("models/private/.layout-version.json");',
            '  out({ code, msg, marker, waitMs: il.HOLD_WAIT_MS });',
            '})();'
        ].join('\n'));
        const after = treeHashes(dir);
        const j = r.json || {};
        const same = JSON.stringify(before) === JSON.stringify(after);
        report('W1 a guard refusal blocks migrate --apply and writes NOTHING',
            r.status === 0 && j.code === 'E_INSTALL_LOCK_HELD' && /424242/.test(String(j.msg || ''))
                && j.marker === false && same && j.waitMs > 0,
            JSON.stringify({ j, same, changed: Object.keys(after).filter((k) => before[k] !== after[k]).slice(0, 4) }));
    }

    // ------------------------------------------------------------------ W2 ---
    // CONTROL: the same fixture migrates when the guard allows. Without this,
    // W1 could be passing because the fixture is unmigratable for another reason.
    {
        const dir = fixture();
        const r = probe(dir, [
            "const migrations = require('./lib/migrations');",
            '(async () => {',
            '  let out1 = null;',
            '  try { out1 = await migrations.migrate({ apply: true }); } catch (e) { out1 = { threw: e.code }; }',
            '  const marker = require("fs").existsSync("models/private/.layout-version.json");',
            '  const lock = require("./lib/install-lock").status();',
            '  out({ ok: out1 && out1.ok, dryRun: out1 && out1.dryRun, marker, lockPresent: lock.present });',
            '})();'
        ].join('\n'));
        const j = r.json || {};
        report('W2 CONTROL: the same fixture migrates when the guard allows, and releases after',
            r.status === 0 && j.ok === true && j.dryRun === false && j.marker === true && j.lockPresent === false,
            JSON.stringify(j));
    }

    // ------------------------------------------------------------------ W3 ---
    {
        const dir = fixture();
        const before = treeHashes(dir);
        const r = probe(dir, [
            REFUSE_STUB,
            "const migrations = require('./lib/migrations');",
            '(() => {',
            '  let code = null, msg = null;',
            '  try { migrations.rollback(); } catch (e) { code = e.code; msg = e.message; }',
            '  out({ code, msg });',
            '})();'
        ].join('\n'));
        const after = treeHashes(dir);
        const j = r.json || {};
        const same = JSON.stringify(before) === JSON.stringify(after);
        report('W3 a guard refusal blocks rollback() with the tree untouched',
            r.status === 0 && j.code === 'E_INSTALL_LOCK_HELD' && same,
            JSON.stringify({ j, same }));
    }

    // ------------------------------------------------------------------ W4 ---
    // THE DOOR. A write-class tool must be refused; a read-class tool must not
    // even look at the lock. Both run against a MIGRATED fixture, so the read
    // has a brain to answer from.
    {
        const dir = fixture();
        const prep = probe(dir, [
            "const migrations = require('./lib/migrations');",
            '(async () => { try { await migrations.migrate({ apply: true }); } catch (e) {} out({ ok: true }); })();'
        ].join('\n'));
        const r = probe(dir, [
            REFUSE_STUB,
            "const mcp = require('./lib/mcp');",
            '(async () => {',
            "  let write = null, wmsg = null;",
            "  try { const w = await mcp.execute('brain_save', { name: 'wiring-probe', content: '# probe' });",
            "        write = (w && w.error) || 'WROTE'; }",
            '  catch (e) { write = e.code; wmsg = e.message; }',
            "  let read = null;",
            "  try { const g = await mcp.execute('brain_list', {});",
            "        read = (g && g.error) ? ('ERR:' + g.error) : 'ok'; }",
            "  catch (e) { read = 'THREW:' + (e.code || e.message); }",
            "  const wrote = require('fs').readdirSync('models/private').filter((n) => n === 'wiring-probe.md').length;",
            '  out({ write, wmsg, read, wrote });',
            '})();'
        ].join('\n'));
        const j = r.json || {};
        report('W4 a guard refusal blocks a WRITE tool at the door, and a read tool still answers',
            prep.json && prep.json.ok === true && r.status === 0
                && j.write === 'E_INSTALL_LOCK_HELD' && /424242/.test(String(j.wmsg || ''))
                && j.wrote === 0 && j.read === 'ok',
            JSON.stringify({ prep: prep.json, j }));
    }

    // --------------------------------------------------------------- W5/W6 ---
    // REAL holder, no stub: a second process over the same models root.
    {
        const dir = fixture();
        const prep = probe(dir, [
            "const migrations = require('./lib/migrations');",
            '(async () => { try { await migrations.migrate({ apply: true }); } catch (e) {} out({ ok: true }); })();'
        ].join('\n'));
        const holdFile = path.join(dir, 'hold.js');
        fs.writeFileSync(holdFile, [
            "const il = require('./lib/install-lock');",
            'const res = il.acquire({ waitMs: 0 });',
            "const timer = setInterval(() => il.heartbeat(), 500);",
            'timer.unref();',
            'setTimeout(() => { il.release(); process.exit(0); }, 15000);'
        ].join('\n'));
        const holder = cp.spawn(process.execPath, [holdFile], { cwd: dir, env: envFor(), stdio: 'ignore' });
        children.push(holder);
        let held = null;
        const end = Date.now() + 10000;
        while (Date.now() < end) {
            held = il.status({ modelRoot: path.join(dir, 'models') });
            if (held.present && held.pid === holder.pid) break;
            spin(50);
        }
        const r = probe(dir, [
            "const mcp = require('./lib/mcp');",
            '(async () => {',
            '  let write = null, wmsg = null;',
            "  try { const w = await mcp.execute('brain_save', { name: 'peer-probe', content: '# peer' });",
            "        write = (w && w.error) || 'WROTE'; }",
            '  catch (e) { write = e.code; wmsg = e.message; }',
            '  let read = null;',
            "  try { const g = await mcp.execute('brain_list', {});",
            "        read = (g && g.error) ? ('ERR:' + g.error) : 'ok'; }",
            "  catch (e) { read = 'THREW:' + (e.code || e.message); }",
            '  out({ write, wmsg, read });',
            '})();'
        ].join('\n'));
        const j = r.json || {};
        try { holder.kill('SIGKILL'); } catch (e) { /* best effort */ }
        report('W5 a REAL holder process refuses the door\'s write and names its pid',
            prep.json && prep.json.ok === true && !!held && held.pid === holder.pid
                && j.write === 'E_INSTALL_LOCK_HELD' && String(j.wmsg).includes('pid ' + holder.pid),
            JSON.stringify({ held: held && { present: held.present, pid: held.pid }, holderPid: holder.pid, j }));
        report('W6 CONTROL: the read tool still answers while that holder is live',
            j.read === 'ok',
            JSON.stringify({ read: j.read }));
    }

    // ------------------------------------------------------------------ W7 ---
    // Re-entrancy. An entry point that calls another one must not refuse itself,
    // and an INNER release must not open the tree to a peer mid-change.
    {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-659-nested-'));
        dirs.push(root);
        const modelRoot = path.join(root, 'models');
        const seen = { innerRan: false, presentDuringInner: null, innerRelease: null };
        const out = il.withInstallLock(() => {
            const inner = il.withInstallLock(() => {
                seen.innerRan = true;
                seen.presentDuringInner = il.status({ modelRoot }).present;
                return 'inner';
            }, { modelRoot });
            seen.innerRelease = il.status({ modelRoot }).present;
            return { inner, outer: 'done' };
        }, { modelRoot });
        const after = il.status({ modelRoot });
        report('W7 CONTROL: nested acquire is re-entrant and only the outer release unlinks',
            out && out.ok !== false && out.inner === 'inner' && out.outer === 'done'
                && seen.innerRan === true && seen.presentDuringInner === true
                && seen.innerRelease === true && after.present === false,
            JSON.stringify({ out, seen, after: { present: after.present } }));
    }

    // ------------------------------------------------------------------ W8 ---
    // bin/erase.js --apply takes the lock before erasure does anything.
    {
        const dir = fixture();
        // `withInstallLock` calls its own module-local acquire, so the seam that
        // must refuse HERE is the mutex it arbitrates with: lib/lock.acquire.
        const r = probe(dir, [
            "const mutex = require('./lib/lock');",
            "mutex.acquire = () => ({ ok: false, reason: 'held' });",
            "const erase = require('./bin/erase.js');",
            '(() => {',
            "  let rc = null, threw = null;",
            "  try { rc = erase.main(['a@b.co', '--file', 'journal.md', '--apply']); }",
            '  catch (e) { threw = e.code || e.message; }',
            '  out({ rc, threw });',
            '})();'
        ].join('\n'));
        const j = r.json || {};
        report('W8 a guard refusal blocks vant erase --apply (rc 1) before erasure runs',
            r.status === 0 && j.rc === 1 && j.threw === null
                && /another vant install is using this models directory/.test(r.stderr || ''),
            JSON.stringify({ j, stderr: String(r.stderr || '').trim().split('\n').slice(-2) }));
    }

    // ------------------------------------------------------------------ W9 ---
    // The operator door the refusal names: report, then --force.
    {
        const dir = fixture();
        const holdFile = path.join(dir, 'hold2.js');
        fs.writeFileSync(holdFile, [
            "const il = require('./lib/install-lock');",
            'il.acquire({ waitMs: 0 });',
            'setTimeout(() => { il.release(); process.exit(0); }, 15000);'
        ].join('\n'));
        const holder = cp.spawn(process.execPath, [holdFile], { cwd: dir, env: envFor(), stdio: 'ignore' });
        children.push(holder);
        let held = null;
        const end = Date.now() + 10000;
        while (Date.now() < end) {
            held = il.status({ modelRoot: path.join(dir, 'models') });
            if (held.present && held.pid === holder.pid) break;
            spin(50);
        }
        const cli = (args) => cp.spawnSync(process.execPath, [path.join(dir, 'bin', 'lock.js'), ...args], {
            cwd: dir, encoding: 'utf8', timeout: 60000, env: envFor()
        });
        const shown = cli(['install']);
        const forced = cli(['install', '--force']);
        try { holder.kill('SIGKILL'); } catch (e) { /* best effort */ }
        report('W9 `vant lock install` names the holder and --force reclaims it',
            !!held && shown.status === 0 && new RegExp('Pid: ' + holder.pid).test(shown.stdout)
                && forced.status === 0 && new RegExp('reclaimed from pid ' + holder.pid).test(forced.stdout),
            JSON.stringify({
                held: held && { pid: held.pid }, holderPid: holder.pid,
                shown: String(shown.stdout || '').trim().split('\n').slice(-4),
                forced: String(forced.stdout || '').trim().split('\n').slice(-2)
            }));
    }
} finally {
    for (const c of children) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
    try { fs.rmSync(BASE, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log(`\n=== install lock wiring: ${results.passed} passed, ${results.failed} failed ===`);
process.exit(results.failed > 0 ? 1 : 0);
