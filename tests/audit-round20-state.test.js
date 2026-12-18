#!/usr/bin/env node
/**
 * Audit round 20 pins — the state.json / succession authority lane.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-state.test.js
 *
 *   R20-S1  a CORRUPT private _succession.json is laundered through the tracked
 *           PUBLIC template on read, and one `trust set` then copies that
 *           template's `core` list into the private authority (re-opening
 *           private reads for a fail-closed brain)
 *   R20-S2  models/state.json is a cross-process read→merge→write with no lock:
 *           two writers silently drop each other's neuron keys
 *   R20-S3  a corrupt state.json is read as "empty" and then OVERWRITTEN with
 *           the caller's merge (lastSession / recentInsights / custom keys gone)
 *   R20-S4  a corrupt succession LEDGER is answered as a valid empty one and
 *           then rewritten, destroying the recorded history
 *
 * Every scenario runs in a CHILD process with cwd = a throwaway tree, because
 * lib/brain and lib/succession both anchor `models/` at process.cwd() AT LOAD
 * TIME — an in-process chdir would be a lie. No repo file is touched.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(os.tmpdir(), 'vant-r20state-' + process.pid);

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* absent */ } }

function fresh(name) {
    const d = path.join(SCRATCH, name);
    rmrf(d);
    fs.mkdirSync(path.join(d, 'models', 'private', 'vant'), { recursive: true });
    fs.mkdirSync(path.join(d, 'models', 'public', 'vant'), { recursive: true });
    return d;
}

function writeTreeState(dir, obj) {
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify(obj));
}

function lib(name) { return JSON.stringify(path.join(ROOT, 'lib', name)); }

function childEnv() {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN; // a pinned brain would move models/ away from cwd
    delete env.VANT_REPO_ROOT;
    return env;
}

/** Run a generated child synchronously; returns the last JSON line it printed. */
function runChild(dir, name, source, timeoutMs = 45000) {
    const file = path.join(dir, name + '.js');
    fs.writeFileSync(file, source);
    const r = spawnSync(process.execPath, [file], {
        cwd: dir, timeout: timeoutMs, encoding: 'utf8', env: childEnv(), maxBuffer: 8 * 1024 * 1024
    });
    const out = String(r.stdout || '');
    const lines = out.trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (e) { /* not the receipt */ }
    }
    throw new Error('child printed no JSON receipt (status ' + r.status + ' signal ' + r.signal + ')\n' +
        'stdout: ' + out.slice(-800) + '\nstderr: ' + String(r.stderr || '').slice(-800));
}

function readIf(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }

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

// ---------------------------------------------------------------------------
// R20-S1 — succession config laundering
// ---------------------------------------------------------------------------
async function r20s1() {
    const dir = fresh('s1');
    const privDir = path.join(dir, 'models', 'private', 'vant');
    writeTreeState(dir, { stack: ['vant'], currentBrain: 'vant' });
    // The shipped template says `high` AND declares a private-read core.
    fs.writeFileSync(path.join(dir, 'models', 'public', 'vant', '_succession.json'), JSON.stringify({
        version: '9.9.9',
        succession: { trust: { default: 'high', core: ['notes', 'lessons', 'identity'], levels: { high: 'x' } } }
    }, null, 2));
    // The operator's PRIVATE authority says `none` — truncated mid-write.
    const corrupt = '{"succession":{"trust":{"default":"none"';
    fs.writeFileSync(path.join(privDir, '_succession.json'), corrupt);

    const out = runChild(dir, 's1', `
        const fs = require('fs');
        const path = require('path');
        const succession = require(${lib('succession')});
        const privDir = path.join(process.cwd(), 'models', 'private', 'vant');
        (async () => {
            // getConfigState() is the round-20 verdict surface; ask for it
            // defensively so a pre-fix tree still prints the BEHAVIOUR that
            // was wrong (the laundered allow) instead of only a TypeError.
            let stateVerdict = null;
            try { stateVerdict = succession.getConfigState(); } catch (e) { stateVerdict = { missing: true }; }
            const receipt = {
                before: succession.privateReadVerdict('notes'),
                level: succession.getTrustLevel(),
                config: succession.getConfig(),
                state: stateVerdict
            };
            succession.setTrustLevel('low');
            receipt.after = succession.privateReadVerdict('notes');
            receipt.afterLevel = succession.getTrustLevel();
            receipt.privateRaw = fs.readFileSync(path.join(privDir, '_succession.json'), 'utf8');
            receipt.quarantined = fs.readdirSync(privDir).filter((f) => f.startsWith('_succession.json.corrupt-'));
            receipt.quarantineRaw = receipt.quarantined.length
                ? fs.readFileSync(path.join(privDir, receipt.quarantined[0]), 'utf8') : null;
            console.log(JSON.stringify(receipt));
        })().catch((e) => console.log(JSON.stringify({ error: e.message })));
    `);

    assert(!out.error, 'child failed: ' + out.error);
    // Pre-fix: the corrupt private file was NOT named — the verdict came back
    // allowed (through the PUBLIC template) and getConfig() handed that template
    // back as if it were the operator's authority.
    assert(out.config === null,
        'getConfig() must not launder the corrupt file through the public template (got ' +
        JSON.stringify(out.config) + ')');
    assert(out.before && out.before.allowed === false,
        'a corrupt private authority must fail closed, got ' + JSON.stringify(out.before));
    assert(out.before.level === 'none', 'corrupt floor must resolve none, got ' + out.before.level);
    assert(out.state && out.state.state === 'corrupt',
        'getConfigState() must name the corruption, got ' + JSON.stringify(out.state));
    assert(out.level === 'none', 'getTrustLevel() must not report the template level, got ' + out.level);
    // The write itself must not import the template's core list.
    let priv = {};
    try { priv = JSON.parse(out.privateRaw); } catch (e) { throw new Error('private config is not JSON: ' + out.privateRaw); }
    assert(!priv?.succession?.trust?.core,
        'trust set copied the PUBLIC template core list into the private authority: ' +
        JSON.stringify(priv?.succession?.trust?.core));
    assert(priv?.succession?.trust?.default === 'low', 'the requested level did not land');
    assert(out.after && out.after.allowed === false,
        'after the write the corrupt brain still reads privately: ' + JSON.stringify(out.after));
    // Evidence preserved: the torn file is renamed, not overwritten.
    assert(out.quarantined.length === 1, 'expected one quarantined _succession.json, got ' + JSON.stringify(out.quarantined));
    assert(out.quarantineRaw === corrupt, 'the quarantined authority is not the operator\'s bytes');
}

// ---------------------------------------------------------------------------
// R20-S2 — cross-process lost update on models/state.json
// ---------------------------------------------------------------------------
function s2ChildSource(tag) {
    return `
        const Storage = require(${lib('storage')});
        // Widen the read→write window: a slow peer read is the real-world case.
        // Under the lock this only serialises; without it both peers read the
        // same snapshot and one set of keys vanishes.
        const origRead = Storage.FileStorage.prototype.read;
        Storage.FileStorage.prototype.read = function (rel, ...rest) {
            const out = origRead.call(this, rel, ...rest);
            if (rel === 'state.json') {
                const end = Date.now() + 6;
                while (Date.now() < end) { /* widen */ }
            }
            return out;
        };
        const brain = require(${lib('brain')});
        const tag = ${JSON.stringify(tag)};
        (async () => {
            for (let i = 0; i < 40; i++) {
                const batch = {};
                batch['p' + tag + '_' + i] = i + 1;
                // A loaded shard can starve the peer past the default 500ms
                // lock wait. An explicit refusal is safe to retry; a silent
                // lost update (the defect this pin grades) still fails the
                // final key-count assertions.
                let saved = false;
                for (let attempt = 0; attempt < 20 && !saved; attempt++) {
                    try {
                        await brain.saveNeuronState(batch);
                        saved = true;
                    } catch (e) {
                        if (!/state\.json write refused: locked/.test(String(e && e.message))) throw e;
                        await new Promise((r) => setTimeout(r, 25));
                    }
                }
                if (!saved) throw new Error('state.json lock stayed held for key ' + ('p' + tag + '_' + i));
            }
            console.log(JSON.stringify({ ok: true, tag }));
        })().catch((e) => console.log(JSON.stringify({ error: e.message, tag })));
    `;
}

function runPair(dir) {
    return new Promise((resolve) => {
        const scriptA = path.join(dir, 's2a.js');
        const scriptB = path.join(dir, 's2b.js');
        fs.writeFileSync(scriptA, s2ChildSource('A'));
        fs.writeFileSync(scriptB, s2ChildSource('B'));
        const results = {};
        let left = 2;
        for (const [tag, script] of [['A', scriptA], ['B', scriptB]]) {
            const cp = spawn(process.execPath, [script], { cwd: dir, env: childEnv() });
            const timer = setTimeout(() => { try { cp.kill('SIGKILL'); } catch (e) { /* gone */ } }, 40000);
            let out = '';
            cp.stdout.on('data', (d) => { out += String(d); });
            cp.stderr.on('data', (d) => { out += String(d); });
            cp.on('close', (code) => {
                clearTimeout(timer);
                results[tag] = { code, out };
                if (--left === 0) resolve(results);
            });
        }
    });
}

async function r20s2() {
    const dir = fresh('s2');
    writeTreeState(dir, { stack: ['vant'], currentBrain: 'vant', neurons: {} });
    const results = await runPair(dir);

    for (const tag of ['A', 'B']) {
        const r = results[tag];
        assert(r.code === 0, 'writer ' + tag + ' exited ' + r.code + ': ' + r.out.slice(-400));
        assert(r.out.includes('"ok":true'), 'writer ' + tag + ' did not finish: ' + r.out.slice(-400));
    }

    const raw = readIf(path.join(dir, 'models', 'state.json'));
    assert(raw, 'no state.json was written');
    const state = JSON.parse(raw);
    const neurons = state.neurons || {};
    const gotA = Object.keys(neurons).filter((k) => k.startsWith('pA_'));
    const gotB = Object.keys(neurons).filter((k) => k.startsWith('pB_'));
    assert(gotA.length === 40, 'writer A landed ' + gotA.length + '/40 keys (silent lost update)');
    assert(gotB.length === 40, 'writer B landed ' + gotB.length + '/40 keys (silent lost update)');
    // The saved stack survives too (the file is a whole-snapshot merge).
    assert(Array.isArray(state.stack) && state.stack[0] === 'vant', 'the brain stack was lost: ' + JSON.stringify(state.stack));
}

// ---------------------------------------------------------------------------
// R20-S3 — corrupt state.json read as empty, then overwritten
// ---------------------------------------------------------------------------
async function r20s3() {
    const dir = fresh('s3');
    const corrupt = '{"stack":["vant"],"currentBrain":"vant","lastSession":{"id":"keep-me"},"recentInsights":["insight"],"custom":{"keep":1}';
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), corrupt);

    const out = runChild(dir, 's3', `
        const fs = require('fs');
        const path = require('path');
        const brain = require(${lib('brain')});
        (async () => {
            await brain.saveNeuronState({ marker: 1 });
            const statePath = path.join(process.cwd(), 'models', 'state.json');
            const after = fs.readFileSync(statePath, 'utf8');
            const siblings = fs.readdirSync(path.dirname(statePath)).filter((f) => f.startsWith('state.json.corrupt-'));
            console.log(JSON.stringify({
                after,
                siblings,
                quarantinedRaw: siblings.length
                    ? fs.readFileSync(path.join(path.dirname(statePath), siblings[0]), 'utf8') : null
            }));
        })().catch((e) => console.log(JSON.stringify({ error: e.message })));
    `);

    assert(!out.error, 'child failed: ' + out.error);
    assert(out.siblings.length >= 1,
        'the corrupt state.json was overwritten with no preserved copy (no state.json.corrupt-* beside it)');
    assert(out.quarantinedRaw === corrupt,
        'the quarantined copy is not the operator\'s bytes: ' + String(out.quarantinedRaw).slice(0, 120));
    const after = JSON.parse(out.after);
    assert(after.neurons && after.neurons.marker === 1, 'the save did not land after the quarantine');
}

// ---------------------------------------------------------------------------
// R20-S4 — corrupt succession ledger answered as empty, then rewritten
// ---------------------------------------------------------------------------
async function r20s4() {
    const dir = fresh('s4');
    const privDir = path.join(dir, 'models', 'private', 'vant');
    writeTreeState(dir, { stack: ['vant'], currentBrain: 'vant' });
    fs.writeFileSync(path.join(privDir, '_succession.json'), JSON.stringify({
        version: '0.8.6', succession: { trust: { default: 'medium' } }
    }, null, 2));
    const corrupt = '{"version":"0.8.6","successions":[{"to":"0.8.4"},{"to":"0.8.5"},{"to":"0.8.6"}';
    fs.writeFileSync(path.join(privDir, '.ledger.json'), corrupt);

    const out = runChild(dir, 's4', `
        const fs = require('fs');
        const path = require('path');
        const succession = require(${lib('succession')});
        const privDir = path.join(process.cwd(), 'models', 'private', 'vant');
        (async () => {
            const before = succession.getLedger();
            succession.logSuccession('0.9.0', 'round-20 pin');
            const after = succession.getLedger();
            const siblings = fs.readdirSync(privDir).filter((f) => f.startsWith('.ledger.json.corrupt-'));
            console.log(JSON.stringify({
                before,
                after,
                siblings,
                quarantinedRaw: siblings.length
                    ? fs.readFileSync(path.join(privDir, siblings[0]), 'utf8') : null
            }));
        })().catch((e) => console.log(JSON.stringify({ error: e.message })));
    `);

    assert(!out.error, 'child failed: ' + out.error);
    // Pre-fix the corrupt read was success-shaped: { entries: [] } with no flag.
    assert(out.before && out.before.corrupt === true,
        'a corrupt ledger must NAME the corruption, got ' + JSON.stringify(out.before));
    assert(out.siblings.length === 1,
        'the corrupt ledger was rewritten in place (no .ledger.json.corrupt-* evidence): ' + JSON.stringify(out.siblings));
    assert(out.quarantinedRaw === corrupt, 'the quarantined ledger is not the operator\'s bytes');
    assert(out.after && !out.after.corrupt, 'the ledger is still corrupt after the write');
    assert(out.after.successions.length === 1 && out.after.successions[0].to === '0.9.0',
        'the new successions row did not land cleanly: ' + JSON.stringify(out.after.successions));
    // The history is preserved in the quarantine, not silently dropped.
    assert(out.quarantinedRaw.includes('0.8.4') && out.quarantinedRaw.includes('0.8.6'),
        'the recorded history was not preserved');
}

async function main() {
    console.log('\n\ud83e\uddf1 AUDIT ROUND 20 PINS (state/succession)\n');
    fs.mkdirSync(SCRATCH, { recursive: true });
    try {
        await check('R20-S1 a corrupt private succession config is not laundered through the public template', r20s1);
        await check('R20-S2 models/state.json takes a cross-process lock (no silent lost update)', r20s2);
        await check('R20-S3 a corrupt state.json is quarantined, never overwritten', r20s3);
        await check('R20-S4 a corrupt succession ledger is named and preserved, not rewritten', r20s4);
    } finally {
        rmrf(SCRATCH);
    }
    console.log('\n' + (failed === 0 ? '\u2705' : '\u274c') + ' round 20 state: ' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        for (const f of failures) console.log('   - ' + f);
        process.exitCode = 1;
    }
}

main().catch((e) => { console.error('harness error: ' + (e && e.stack || e)); process.exitCode = 1; });
