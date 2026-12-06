#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('r47-trust');
/**
 * The trust ledger's CORRUPTION verdict (round 47)
 * ===============================================
 * `_hydrate()` folded state-store's `reason: 'corrupt'` into `absent`, so a torn
 * trust.json read as "fresh": `isQuarantined()` answered FALSE for a quarantined
 * agent, every score fell back to the default, and the next mutation overwrote
 * the torn bytes with that fresh state — un-quarantining a quarantined agent with
 * no evidence left anywhere. `_persist()` also returned undefined, so nine call
 * sites answered success for a write that was refused.
 *
 * These pins hold the round-47 contract:
 *   1. TORN IS NOT FRESH: a torn ledger keeps its quarantines (salvaged from the
 *      complete entries in the payload) and reports state 'corrupt'.
 *   2. EVIDENCE FIRST: the exact torn bytes are copied to `<file>.corrupt-<ts>`
 *      before anything replaces them, and the verdict names the copy.
 *   3. NO BLIND REPLACEMENT: a torn ledger may only be replaced after the bytes
 *      are preserved; the next real mutation persists the repaired ledger and
 *      says whether it landed.
 *   4. WRITE VERDICTS: a refused persist answers persisted:false from record(),
 *      and every mutator that writes carries the verdict.
 *   5. CONTROLS: a healthy ledger's round-trip is unchanged, and a genuinely
 *      absent ledger still starts fresh with no corruption noise.
 *
 * Every child is a real bounded process: the defect is a hydrate-time decision,
 * so it only exists across an import. Self-reporting: exit 1 on failure.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = process.cwd();
const results = { passed: 0, failed: 0 };
const failures = [];

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push({ name, error: e.message });
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

/** Run a child against THIS tree and this scratch brain (inherits VANT_BRAIN). */
function run(src) {
    const r = spawnSync(process.execPath, ['-e', src], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env }
    });
    return { out: r.stdout || '', err: r.stderr || '', status: r.status };
}

function outJson(r) {
    const line = String(r.out).split('\n').reverse().find((l) => l.trim().startsWith('OUT '));
    if (!line) throw new Error('no OUT line; stdout=' + r.out.slice(0, 400) + ' stderr=' + r.err.slice(0, 400));
    return JSON.parse(line.slice(4));
}

function brainName() {
    const env = process.env.VANT_BRAIN;
    assert(env && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(env), 'scratch brain not pinned (VANT_BRAIN=' + env + ')');
    return env;
}

function stateDir() {
    return path.join(ROOT, 'models', 'private', brainName(), 'state');
}

function stateFile() {
    return path.join(stateDir(), 'trust.json');
}

function readLedger() {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
}

function evidenceFiles() {
    try {
        return fs.readdirSync(stateDir()).filter((f) => f.startsWith('trust.json.corrupt-'));
    } catch (e) {
        return [];
    }
}

// ── 1. seed a real ledger through the module itself ─────────────────────
function seed() {
    const r = run(`
const t = require('./lib/trust');
(async () => {
    t.clearState();
    const q = await t.quarantine('bad-actor', 'r47-trustcorrupt');
    const rec = t.record('keepme', 'help', { positive: true, value: 0.4 });
    console.log('OUT ' + JSON.stringify({ q, rec }));
})();
`);
    const v = outJson(r);
    assert(v.q && v.q.quarantined === true, 'seed did not quarantine: ' + JSON.stringify(v));
    const j = readLedger();
    assert(j.quarantined && j.quarantined['bad-actor'], 'seed quarantine not on disk');
    assert(j.scores && typeof j.scores.keepme === 'number' && j.scores.keepme > 0.5,
        'seed score not on disk: ' + JSON.stringify(j.scores));
    return j;
}

/** Torn bytes that still contain the complete quarantine entry. */
function tear() {
    const raw = fs.readFileSync(stateFile(), 'utf8');
    const at = raw.indexOf('"verifications"');
    assert(at > -1, 'unexpected ledger layout (no verifications key)');
    const torn = raw.slice(0, at + 5); // mid-string: invalid JSON, quarantine block intact
    let threw = false;
    try { JSON.parse(torn); } catch (e) { threw = true; }
    assert(threw, 'the torn fixture must not parse');
    assert(torn.includes('"bad-actor"'), 'the torn fixture must still carry the quarantine entry');
    fs.writeFileSync(stateFile(), torn);
    return torn;
}

// ── pins ─────────────────────────────────────────────────────────────────
seed();

test('P1 a torn ledger does not un-quarantine a quarantined agent', () => {
    tear();
    const v = outJson(run(`
const t = require('./lib/trust');
let verdict = null;
try { verdict = t.ledgerVerdict(); } catch (e) { verdict = { error: e.message }; }
console.log('OUT ' + JSON.stringify({
    quarantined: t.isQuarantined('bad-actor'),
    listed: t.getQuarantined().map((q) => q.agentId),
    verdict
}));
`));
    assert(v.quarantined === true, 'isQuarantined answered false from a torn ledger');
    assert(v.listed.includes('bad-actor'), 'getQuarantined lost the salvaged entry: ' + JSON.stringify(v.listed));
    assert(v.verdict.state === 'corrupt', 'hydrate state is ' + v.verdict.state + ' (a torn ledger is not fresh)');
});

test('P2 the torn bytes are kept as evidence and the verdict names the copy', () => {
    const v = outJson(run(`
const t = require('./lib/trust');
let verdict = null;
try { verdict = t.ledgerVerdict(); } catch (e) { verdict = { error: e.message }; }
console.log('OUT ' + JSON.stringify({ verdict }));
`));
    assert(v.verdict.corrupt && v.verdict.corrupt.evidence,
        'no evidence copy recorded: ' + JSON.stringify(v.verdict));
    assert(v.verdict.corrupt.salvaged >= 1, 'salvage count not reported: ' + JSON.stringify(v.verdict.corrupt));
    assert(fs.existsSync(v.verdict.corrupt.evidence), 'evidence path does not exist: ' + v.verdict.corrupt.evidence);
    assert(fs.readFileSync(v.verdict.corrupt.evidence, 'utf8').includes('"bad-actor"'),
        'evidence copy does not hold the torn bytes');
    assert(fs.readFileSync(stateFile(), 'utf8').includes('"bad-actor"'),
        'the live file was replaced before evidence was kept');
});

test('P3 the next mutation replaces the torn ledger with a REPAIRED one and says it landed', () => {
    const v = outJson(run(`
const t = require('./lib/trust');
const r = t.record('newone', 'help', { positive: true, value: 0.1 });
console.log('OUT ' + JSON.stringify({ r, quarantined: t.isQuarantined('bad-actor') }));
`));
    assert(v.r.persisted === true, 'the repaired write did not report success: ' + JSON.stringify(v.r));
    const j = readLedger(); // throws if the repair is still torn
    assert(j.quarantined && j.quarantined['bad-actor'],
        'the repaired ledger lost the salvaged quarantine: ' + JSON.stringify(j.quarantined));
    assert(j.scores && j.scores.newone !== undefined, 'the new score is not on disk');
    assert(v.quarantined === true, 'quarantine vanished after the repair');
});

test('P4 a refused persist answers persisted:false (it used to answer nothing)', () => {
    const v = outJson(run(`
const ss = require('./lib/state-store');
ss.persist = () => false;          // the write is refused
const t = require('./lib/trust');
const r = t.record('refused', 'help', { positive: true, value: 0.1 });
const q = t.setRequired('write_brain', 0.9);
console.log('OUT ' + JSON.stringify({ r, q }));
`));
    assert(v.r.persisted === false, 'record() claimed a write that was refused: ' + JSON.stringify(v.r));
    assert(v.q.persisted === false, 'setRequired() claimed a write that was refused: ' + JSON.stringify(v.q));
});

test('P5 CONTROL a healthy ledger keeps its round-trip (record, quarantine, release)', () => {
    const v = outJson(run(`
const t = require('./lib/trust');
(async () => {
    t.clearState();
    const rec = t.record('ok-agent', 'help', { positive: true, value: 0.2 });
    const q = await t.quarantine('fresh-bad', 'control');
    const seen = t.isQuarantined('fresh-bad');
    const rel = t.release('fresh-bad');
    let verdict = null;
    try { verdict = t.ledgerVerdict(); } catch (e) { verdict = { error: e.message }; }
    console.log('OUT ' + JSON.stringify({ rec, q, seen, rel, verdict }));
})();
`));
    assert(v.rec.persisted === true, 'healthy record did not persist');
    assert(v.q.quarantined === true && v.q.persisted === true, 'healthy quarantine is wrong: ' + JSON.stringify(v.q));
    assert(v.seen === true, 'healthy quarantine is not visible');
    assert(v.rel.released === true && v.rel.persisted === true, 'healthy release is wrong: ' + JSON.stringify(v.rel));
    // clearState() deliberately leaves the process at 'absent' (the clear was
    // its own decision); what matters is that nothing reports corruption.
    assert(v.verdict.state !== 'corrupt' && v.verdict.state !== 'denied',
        'healthy ledger state is ' + v.verdict.state);
    assert(v.verdict.corrupt === null, 'healthy ledger reported corruption');
});

test('P6 CONTROL an absent ledger starts fresh with no corruption noise', () => {
    const before = evidenceFiles().length;
    const v = outJson(run(`
const t = require('./lib/trust');
t.clearState();
let verdict = null;
try { verdict = t.ledgerVerdict(); } catch (e) { verdict = { error: e.message }; }
console.log('OUT ' + JSON.stringify({
    quarantined: t.isQuarantined('ghost'),
    verdict
}));
`));
    assert(v.quarantined === false, 'an empty ledger must answer "nobody is quarantined"');
    assert(v.verdict.state === 'absent', 'empty ledger state is ' + v.verdict.state);
    assert(v.verdict.corrupt === null, 'empty ledger reported corruption');
    assert(evidenceFiles().length === before, 'an absent ledger produced evidence files');
});

console.log('');
if (results.failed) {
    console.log('FAILURES:');
    for (const f of failures) console.log('  - ' + f.name + ': ' + f.error);
    console.log(results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(1);
}
console.log(results.passed + ' passed, 0 failed');
