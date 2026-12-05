#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-trust-hydrate');
/**
 * The trust ledger's hydration contract (finding, 2026-12-04)
 * ==========================================================
 * lib/trust.js used to bank `_trustHydrated = true` BEFORE the state read, so a
 * read-denying sandbox produced exactly one honest failure and then a process
 * lifetime of silence: the first `isQuarantined()` threw, every call after it
 * answered from the still-empty maps, and a governance gate read a ledger it
 * could not open as "nobody is quarantined". Worse, the next mutation persisted
 * those empty maps OVER the real ledger - scores, karma and QUARANTINES gone.
 *
 * The fix is a state machine (pending / loaded / absent / denied) where only
 * the non-throwing outcomes count as progress and `denied` is retryable. These
 * pins hold it in place, in four shapes:
 *
 *   1. COLD DENIAL: import is total (no throw out of require), every ledger
 *      touch throws E_STATE_READ - the second one as loudly as the first -
 *      mutations refuse, the state file survives, and unblocking the sandbox
 *      HEALS the process (the next touch re-reads and sees the quarantine).
 *   2. THE PERSIST SEAM: `_persistNow()` against an unreadable ledger answers
 *      false and leaves the file byte-intact (a transient denial must never
 *      become durable data loss).
 *   3. HEALTHY CONTROL: a readable ledger is unchanged - import loads, the
 *      seeded quarantine is visible, scores/records work (no over-tightening).
 *   4. ABSENT IS NOT DENIED: an intentionally empty ledger still answers
 *      "nothing here" instead of refusing - the distinction the whole fix
 *      rests on.
 *
 * Every child is a real process, because the bug was a PROCESS-LIFETIME bug
 * (the poisoning only exists across calls within one module instance).
 *
 * Self-reporting suite: exit 1 on fail. Cleans its state file on exit.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = process.cwd();
const LIB_TRUST = path.join(ROOT, 'lib', 'trust.js');
const LIB_SANDBOX = path.join(ROOT, 'lib', 'sandbox.js');

const results = { passed: 0, failed: 0 };
const failures = [];

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        failures.push({ name, error: e.message });
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

/** Run a child against THIS tree and this scratch brain. */
function run(src) {
    const r = spawnSync(process.execPath, ['-e', src], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env }
    });
    return { out: r.stdout || '', err: r.stderr || '', status: r.status };
}

function lastJson(out) {
    const line = String(out).split('\n').reverse().find((l) => l.trim().startsWith('{'));
    if (!line) return null;
    try { return JSON.parse(line); } catch (e) { return null; }
}

/** The live trust state file for the brain this suite runs in.
 *  Order: VANT_BRAIN (what scratch-brain pins and the children inherit), then
 *  models/state.json's currentBrain, then the newest state file on disk. */
function trustStatePath() {
    const envBrain = process.env.VANT_BRAIN;
    if (envBrain && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(envBrain)) {
        const pinned = path.join(ROOT, 'models', 'private', envBrain, 'state', 'trust.json');
        if (fs.existsSync(pinned)) return pinned;
    }
    let brain = 'vant';
    try {
        const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'models', 'state.json'), 'utf8'));
        if (st && st.currentBrain) brain = st.currentBrain;
        else if (st && Array.isArray(st.stack) && st.stack.length) brain = st.stack[st.stack.length - 1];
    } catch (e) { /* fresh tree: default brain */ }
    return path.join(ROOT, 'models', 'private', brain, 'state', 'trust.json');
}

function fileQuarantines(file) {
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Object.keys((j && j.quarantined) || {});
    } catch (e) {
        return null;
    }
}

/** Seed a REAL ledger with a quarantine, through the module itself. */
function seed() {
    const r = run(`
const trust = require(${JSON.stringify(LIB_TRUST)});
trust.clearState();
trust.quarantine('bad-actor', 'pinned-by-trust-hydrate-poison').then((v) => {
    console.log('SEED ' + JSON.stringify(v));
}).catch((e) => {
    console.log('SEED_ERR ' + (e && e.message));
});
`);
    assert(lastJson(r.out) === null && /SEED \{/.test(r.out), 'seed failed: ' + r.out.slice(0, 300) + r.err.slice(0, 300));
    const file = trustStatePath();
    const q = fileQuarantines(file);
    assert(q && q.includes('bad-actor'), 'seed did not land in ' + file + ' (got ' + JSON.stringify(q) + ')');
    return file;
}

// ── 1. cold denial ───────────────────────────────────────────────────────
test('P1 a denied ledger refuses EVERY read (not just the first) and heals when the denial lifts', () => {
    const file = seed();

    const r = run(`
const sandbox = require(${JSON.stringify(LIB_SANDBOX)});
sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true });
const out = { importThrew: false, stateAtImport: null };
let trust = null;
try { trust = require(${JSON.stringify(LIB_TRUST)}); } catch (e) { out.importThrew = true; out.importError = e && e.code; }
if (trust) {
    out.stateAtImport = trust._hydrateState();
    out.codes = [];
    out.reads = [];
    for (let i = 0; i < 2; i++) {
        try { out.reads.push(trust.isQuarantined('bad-actor')); } catch (e) { out.codes.push(e && e.code); out.reads.push('threw'); }
    }
    try { out.can = trust.can('bad-actor', 'vote'); } catch (e) { out.can = 'threw:' + (e && e.code); }
    try { trust.record('intruder', 'help', { positive: true }); out.record = 'wrote'; } catch (e) { out.record = 'threw:' + (e && e.code); }
    // The denial lifts: the next touch must RE-READ, not answer from empty maps.
    sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
    try { out.healed = trust.isQuarantined('bad-actor'); } catch (e) { out.healed = 'threw:' + (e && e.code); }
    out.stateAfterHeal = trust._hydrateState();
}
console.log(JSON.stringify(out));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200) + r.err.slice(0, 300));
    assert(d.importThrew === false, 'require() must stay total under a denied read, got a throw (' + d.importError + ')');
    assert(d.stateAtImport === 'denied', 'import-time denial must be remembered as denied (not loaded/absent), got ' + d.stateAtImport);
    assert(d.reads[0] === 'threw' && d.reads[1] === 'threw', 'BOTH reads must refuse; got ' + JSON.stringify(d.reads));
    assert(JSON.stringify(d.codes) === JSON.stringify(['E_STATE_READ', 'E_STATE_READ']), 'refusals must be typed E_STATE_READ, got ' + JSON.stringify(d.codes));
    assert(d.can === 'threw:E_STATE_READ', 'can() must refuse on an unreadable ledger, got ' + d.can);
    assert(d.record === 'threw:E_STATE_READ', 'record() must not write into an unreadable ledger, got ' + d.record);
    assert(d.healed === true, 'after the denial lifts the next read must see the quarantine; got ' + d.healed);
    assert(d.stateAfterHeal === 'loaded', 'healed hydrate must land as loaded, got ' + d.stateAfterHeal);
    const q = fileQuarantines(file);
    assert(q && q.includes('bad-actor'), 'the ledger on disk must survive a denied read, got ' + JSON.stringify(q));
});

// ── 2. the persist seam ──────────────────────────────────────────────────
test('P2 _persistNow() refuses on an unreadable ledger and leaves the file intact', () => {
    const file = seed();
    const before = fs.readFileSync(file, 'utf8');

    const r = run(`
const sandbox = require(${JSON.stringify(LIB_SANDBOX)});
sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: true });
let trust = null, threw = false;
try { trust = require(${JSON.stringify(LIB_TRUST)}); } catch (e) { threw = true; }
let ok = null;
if (trust) { try { ok = trust._persistNow(); } catch (e) { ok = 'threw:' + (e && e.code); } }
console.log(JSON.stringify({ threw: threw, ok: ok, state: trust ? trust._hydrateState() : null }));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200));
    assert(d.threw === false, 'require() threw instead of loading (old shape)');
    assert(d.ok === false, '_persistNow() must answer false when the ledger was never read, got ' + JSON.stringify(d.ok));
    const after = fs.readFileSync(file, 'utf8');
    assert(after === before, 'a denied read must not rewrite the ledger (persist guard)');
    const q = fileQuarantines(file);
    assert(q && q.includes('bad-actor'), 'quarantines must survive the refused persist, got ' + JSON.stringify(q));
});

// ── 3. healthy control ───────────────────────────────────────────────────
test('P3 a readable ledger is unchanged: loads, sees the quarantine, records normally', () => {
    // CONTROL: this is the pre-fix behaviour too. It is here so a fix that
    // over-tightens the healthy path (refusing a readable ledger) is caught.
    seed();
    const r = run(`
const trust = require(${JSON.stringify(LIB_TRUST)});
const out = { quarantined: null, can: null, score: null, recorded: null };
try { out.quarantined = trust.isQuarantined('bad-actor'); } catch (e) { out.quarantined = 'threw:' + (e && e.code); }
try { out.can = trust.can('bad-actor', 'vote'); } catch (e) { out.can = 'threw:' + (e && e.code); }
out.score = trust.getScore('nobody-yet');
out.recorded = trust.record('good-actor', 'help', { positive: true }).score > 0.5;
out.othersVisible = trust.isQuarantined('someone-else');
console.log(JSON.stringify(out));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200));
    assert(d.quarantined === true, 'the persisted quarantine must hydrate, got ' + JSON.stringify(d.quarantined));
    assert(d.can === false, 'a quarantined agent must be denied by can(), got ' + JSON.stringify(d.can));
    assert(d.score === 0.5, 'an unknown id still mints the neutral default, got ' + d.score);
    assert(d.recorded === true, 'record() must work on a readable ledger');
    assert(d.othersVisible === false, 'a clean agent must not read as quarantined, got ' + JSON.stringify(d.othersVisible));
});

// ── 4. absent is not denied ──────────────────────────────────────────────
test('P4 an intentionally empty ledger answers "nothing here", it does not refuse', () => {
    // CONTROL: an absent ledger answered `false` / 0.5 before the fix and must
    // still answer that way. Absent is not denied - if this pin fails, the fix
    // turned "nothing here" into "I cannot answer", which is over-reach.
    const r = run(`
const trust = require(${JSON.stringify(LIB_TRUST)});
trust.clearState();
const out = { quarantined: null, score: null, recorded: null };
try { out.quarantined = trust.isQuarantined('nobody'); } catch (e) { out.quarantined = 'threw:' + (e && e.code); }
try { out.score = trust.getScore('fresh-id'); } catch (e) { out.score = 'threw:' + (e && e.code); }
try { out.recorded = trust.record('fresh-id', 'help', { positive: true }).score > 0.5; } catch (e) { out.recorded = 'threw:' + (e && e.code); }
console.log(JSON.stringify(out));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200) + r.err.slice(0, 200));
    assert(d.quarantined === false, 'an empty ledger answers false, got ' + JSON.stringify(d.quarantined));
    assert(d.score === 0.5, 'an empty ledger mints the default score, got ' + d.score);
    assert(d.recorded === true, 'an empty ledger accepts records (it persists a fresh one)');
});

// ── 5-7. the call sites that used to swallow the denial ──────────────────
//
// These three take the module out of the picture and stub `lib/trust.js` with
// the only behaviour that matters to them: a read that throws E_STATE_READ.
// That isolates the CALL SITE, which is where the fail-open lived - a catch
// that wrapped `require` and the read together (node-registry, consensus) or
// treated a throw as "no trust data" (security/gates). Pre-fix all three let a
// quarantined agent through with a ledger nobody could read.

const TRUST_THROW_STUB = `
const p = require.resolve(${JSON.stringify(LIB_TRUST)});
const denied = () => { const e = new Error('trust state unreadable: denied'); e.code = 'E_STATE_READ'; throw e; };
require.cache[p] = { id: p, filename: p, loaded: true, exports: { isQuarantined: denied, getScore: denied } };
`;

test('P5 node-registry refuses a peer it cannot clear against an unreadable ledger', () => {
    const r = run(`${TRUST_THROW_STUB}
const reg = require(${JSON.stringify(path.join(ROOT, 'lib', 'node-registry.js'))});
let out = {};
try {
    const res = reg.register({ id: 'bad-actor', host: 'localhost', port: 1 });
    out.code = res && res.code;
    out.registered = !!(res && !res.error); // the refusal carries the id too, so grade the error
} catch (e) { out.code = e && e.code; }
console.log(JSON.stringify(out));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200) + r.err.slice(0, 200));
    assert(d.code === 'E_TRUST_UNREADABLE', 'a peer must not register when the trust ledger cannot be read, got ' + JSON.stringify(d));
    assert(d.registered === false || d.registered === undefined, 'the peer was registered anyway: ' + JSON.stringify(d));
});

test('P6 consensus refuses a ballot it cannot clear against an unreadable ledger', () => {
    const r = run(`
${TRUST_THROW_STUB}
const consensus = require(${JSON.stringify(path.join(ROOT, 'lib', 'consensus.js'))});
(async () => {
    const out = {};
    const created = await consensus.create('pin-trust-hydrate-topic', { ballot: ['yes', 'no'], requireRegistry: false });
    out.created = created && created.status;
    const v = await consensus.vote('pin-trust-hydrate-topic', 'yes', 'bad-actor', {});
    out.code = v && v.code;
    out.counted = !!(v && (v.topic || v.accepted));
    console.log(JSON.stringify(out));
})().catch((e) => console.log(JSON.stringify({ fatal: e.message })));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 300) + r.err.slice(0, 200));
    assert(d.created === 'open', 'the pin could not open a topic: ' + JSON.stringify(d));
    assert(d.code === 'E_TRUST_UNREADABLE', 'a vote must be refused when the trust ledger cannot be read, got ' + JSON.stringify(d));
});

test('P7 security/gates refuses a connect instead of reading a denial as neutral trust', () => {
    const r = run(`${TRUST_THROW_STUB}
const gatesMod = require(${JSON.stringify(path.join(ROOT, 'lib', 'security', 'gates.js'))});
const g = new gatesMod.SecurityGates();
const verdict = g.canConnect('bad-actor', {});
console.log(JSON.stringify({ allowed: verdict && verdict.allowed, reason: verdict && verdict.reason }));
`);
    const d = lastJson(r.out);
    assert(d, 'child produced no JSON: ' + r.out.slice(0, 200) + r.err.slice(0, 200));
    assert(d.allowed === false, 'an unreadable ledger must not read as an allowed connect, got ' + JSON.stringify(d));
    assert(/unreadable/i.test(String(d.reason)), 'the refusal must name the unreadable ledger, got ' + JSON.stringify(d.reason));
});

// ── report + cleanup ─────────────────────────────────────────────────────
try {
    const trust = require(LIB_TRUST);
    trust.clearState();
} catch (e) { /* best effort */ }

console.log('\n' + '='.repeat(50));
console.log(`Passed: ${results.passed}  Failed: ${results.failed}`);
if (results.failed) {
    for (const f of failures) console.log(`  FAILED ${f.name}: ${f.error}`);
}
console.log('='.repeat(50));
process.exit(results.failed ? 1 : 0);
