#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('r49-scen-era');
/**
 * The scenario and era ledgers' CORRUPTION and WRITE verdicts (round 49)
 * ======================================================================
 * The state-persistence recon named these two as the last fire-and-forget
 * `stateStore.persist` callers. Both folded state-store's `reason:'corrupt'`
 * into "fresh", so:
 *
 *   - `lib/scenario.js`: a torn `state/universe-scenarios.json` read as
 *     `{scenarios:{}}`, and the next `assembleCrew`/task write replaced the
 *     bytes — the crew roster and every recorded task verdict were gone with no
 *     copy anywhere, and `describeCrew` answered `E_SCENARIO_ABSENT` ("no such
 *     crew") for a crew that was on disk.
 *   - `lib/era.js`: a torn `state/era-current.json` read as "no era yet"
 *     (`current()` answered `{open:false}`), and `start()` overwrote it; every
 *     `_persistCurrent`/`_persistArchive`/close-clear discarded the persist
 *     boolean, and `close()` compacted the live era in place, pushed it into the
 *     in-memory archive, cleared memory and cleared the file — so a refused
 *     archive write answered `ok:true` while the rollup was nowhere and the open
 *     era had already been destroyed.
 *
 * The pins hold the round-47 contract these two were missing:
 *   1. TORN IS NOT FRESH: an unread store is reported as such, not served as an
 *      empty ledger / a closed era.
 *   2. EVIDENCE FIRST: the exact unread bytes are copied to `<file>.corrupt-<ts>`
 *      before anything can replace them.
 *   3. NO BLIND REPLACEMENT: a write over an unread store is refused, and the
 *      bytes are unchanged afterwards.
 *   4. WRITE VERDICTS: a refused persist is answerable (`persisted:false` +
 *      reason/code), and memory never claims a line the disk does not hold.
 *   5. CONTROLS: a healthy round-trip is unchanged, and a genuinely absent store
 *      still starts fresh without corruption noise.
 *
 * Every pin runs in a real bounded child: the defect is a hydrate-time decision,
 * so it only exists across an import. Self-reporting: exit 1 on failure.
 */

const { spawnSync } = require('child_process');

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
    if (!line) throw new Error('no OUT line; stdout=' + r.out.slice(0, 500) + ' stderr=' + r.err.slice(0, 500));
    return JSON.parse(line.slice(4));
}

/** Fresh era files per pin: the suite shares one scratch brain across children. */
const CLEAN_ERA = `
(() => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join('models', 'private', process.env.VANT_BRAIN, 'state');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    for (const f of fs.readdirSync(dir)) if (f.startsWith('era-')) fs.unlinkSync(path.join(dir, f));
})();
`;

const SCEN_FILE = 'state/r49-universe-scenarios.json';
const TORN = '{"kind":"vant-protocol-state","module":"scenario","scenarios":{"roster":';

console.log('round 49: scenario + era ledger verdicts');
console.log('=======================================');

// ==================== SCENARIO LEDGER ====================

test('R49-S1 a torn scenario ledger refuses instead of answering "no crew" (and keeps evidence)', () => {
    const v = outJson(run(`
const fs = require('fs');
const path = require('path');
const brain = process.env.VANT_BRAIN;
const file = path.join('models','private',brain,${JSON.stringify(SCEN_FILE)});
fs.mkdirSync(path.dirname(file), { recursive: true });
const TORN = ${JSON.stringify(TORN)};
fs.writeFileSync(file, TORN);
const scenario = require('./lib/scenario');
const out = scenario.describeCrew({ crew: 'pilot', ledgerFile: ${JSON.stringify(SCEN_FILE)} });
const health = scenario.ledgerHealth();
const dir = path.dirname(file);
const evidence = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
const evidenceBytes = evidence.length ? fs.readFileSync(path.join(dir, evidence[0]), 'utf8') : null;
console.log('OUT ' + JSON.stringify({
    ok: out.ok,
    code: out.code,
    state: out.state || null,
    evidence: out.evidence || null,
    health,
    evidenceCount: evidence.length,
    evidenceMatchesTorn: evidenceBytes === TORN,
    bytesUnchanged: fs.readFileSync(file, 'utf8') === TORN
}));
`));
    assert(v.ok === false, 'a torn ledger must refuse (got ok:' + v.ok + ')');
    assert(v.code === 'E_STATE_CORRUPT', 'expected E_STATE_CORRUPT, got ' + v.code);
    assert(v.state === 'corrupt', 'state should name corruption, got ' + v.state);
    assert(!!v.evidence, 'the refusal must name the evidence copy');
    assert(v.evidenceCount >= 1, 'no .corrupt-* evidence file was written');
    assert(v.evidenceMatchesTorn === true, 'the evidence copy is not the torn bytes');
    assert(v.bytesUnchanged === true, 'the torn bytes were modified by a read');
});

test('R49-S2 assembling a crew over a torn ledger refuses and does not replace the bytes', () => {
    const v = outJson(run(`
const fs = require('fs');
const path = require('path');
const brain = process.env.VANT_BRAIN;
const file = path.join('models','private',brain,${JSON.stringify(SCEN_FILE)});
fs.mkdirSync(path.dirname(file), { recursive: true });
const TORN = ${JSON.stringify(TORN)};
fs.writeFileSync(file, TORN);
const scenario = require('./lib/scenario');
const out = scenario.assembleCrew({ name: 'pilot', agents: 2, budget: 10, ledgerFile: ${JSON.stringify(SCEN_FILE)} });
console.log('OUT ' + JSON.stringify({
    out: { ok: out.ok, code: out.code, state: out.state || null, ledgerPersisted: out.ledgerPersisted },
    bytesUnchanged: fs.readFileSync(file, 'utf8') === TORN
}));
`));
    assert(v.out.ok === false, 'a write over a torn ledger must refuse');
    assert(v.out.code === 'E_STATE_CORRUPT', 'expected E_STATE_CORRUPT, got ' + v.out.code);
    assert(v.out.ledgerPersisted === false, 'the refusal must say the ledger did not persist');
    assert(v.bytesUnchanged === true, 'the torn bytes were replaced by a refused write');
});

test('R49-S3 CONTROL: a healthy marked ledger serves its crew, and an absent one is merely absent', () => {
    const v = outJson(run(`
const fs = require('fs');
const path = require('path');
const canonical = require('./lib/state/canonical');
const gs = require('./lib/state/genesis-snapshot');
const brain = process.env.VANT_BRAIN;
const file = path.join('models','private',brain,${JSON.stringify(SCEN_FILE)});
fs.mkdirSync(path.dirname(file), { recursive: true });
try { fs.unlinkSync(file); } catch (e) {}
const scenario = require('./lib/scenario');
const absent = scenario.describeCrew({ crew: 'pilot', ledgerFile: ${JSON.stringify(SCEN_FILE)} });

const tag = gs.universeTag(undefined);
const id = canonical.hash({ kind: 'universe-scenario', v: 1, name: 'pilot', task: 'crew', universeTag: tag });
const record = {
    kind: 'vant-protocol-state', module: 'scenario', v: 1,
    scenarios: { [id]: { kind: 'universe-scenario', v: 1, scenario: 'pilot', phase: 'crew', workspace: 'scenario-pilot', budget: 10, crew: [], universeTag: tag, assembledAt: 1 } }
};
fs.writeFileSync(file, JSON.stringify(record));
scenario._resetLedgerHealth();
const healthy = scenario.describeCrew({ crew: 'pilot', ledgerFile: ${JSON.stringify(SCEN_FILE)} });
console.log('OUT ' + JSON.stringify({
    absent: { ok: absent.ok, code: absent.code },
    healthy: { ok: healthy.ok, phase: healthy.scenario && healthy.scenario.phase },
    health: scenario.ledgerHealth()
}));
`));
    assert(v.absent.ok === false && v.absent.code === 'E_SCENARIO_ABSENT', 'an absent ledger must answer E_SCENARIO_ABSENT, got ' + v.absent.code);
    assert(v.healthy.ok === true, 'a healthy marked ledger must serve its crew');
    assert(v.healthy.phase === 'crew', 'the served crew row is wrong: ' + v.healthy.phase);
    assert(!v.health.evidence, 'a healthy ledger produced corruption evidence');
});

// ==================== ERA LEDGER ====================

const ERA_TORN = '{"kind":"vant-protocol-state","module":"era","era":{"id":"era-torn","startedAt":1';

test('R49-E1 a torn current-era file reports corruption + evidence, not "no era yet"', () => {
    const v = outJson(run(CLEAN_ERA + `
const fs = require('fs');
const path = require('path');
const brain = process.env.VANT_BRAIN;
const file = path.join('models','private',brain,'state','era-current.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
const TORN = ${JSON.stringify(ERA_TORN)};
fs.writeFileSync(file, TORN);
const era = require('./lib/era');
const cur = era.current();
const health = era.stateHealth();
const dir = path.dirname(file);
const evidence = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
console.log('OUT ' + JSON.stringify({
    cur: { open: cur.open, code: cur.code, reason: cur.reason || null, evidence: cur.evidence || null },
    health: health.current,
    evidenceCount: evidence.length,
    bytesUnchanged: fs.readFileSync(file, 'utf8') === TORN
}));
`));
    assert(v.cur.open === false, 'an unread era cannot be open');
    assert(v.cur.code === 'E_STATE_CORRUPT', 'expected E_STATE_CORRUPT, got ' + v.cur.code);
    assert(v.cur.reason === 'corrupt', 'reason should be corrupt, got ' + v.cur.reason);
    assert(!!v.cur.evidence, 'the refusal must name the evidence copy');
    assert(v.evidenceCount >= 1, 'no .corrupt-* evidence file was written');
    assert(v.bytesUnchanged === true, 'the torn bytes were modified by a read');
});

test('R49-E2 start() over a torn era file refuses and leaves the bytes alone', () => {
    const v = outJson(run(CLEAN_ERA + `
const fs = require('fs');
const path = require('path');
const brain = process.env.VANT_BRAIN;
const file = path.join('models','private',brain,'state','era-current.json');
fs.mkdirSync(path.dirname(file), { recursive: true });
const TORN = ${JSON.stringify(ERA_TORN)};
fs.writeFileSync(file, TORN);
const era = require('./lib/era');
Promise.resolve(era.start('round 49 probe')).then((out) => {
    console.log('OUT ' + JSON.stringify({
        out: { ok: out.ok, code: out.code, persisted: out.persisted, reason: out.reason || null },
        bytesUnchanged: fs.readFileSync(file, 'utf8') === TORN,
        open: era.current().open
    }));
});
`));
    assert(v.out.ok === false, 'start over a torn file must refuse');
    assert(v.out.code === 'E_STATE_CORRUPT', 'expected E_STATE_CORRUPT, got ' + v.out.code);
    assert(v.out.persisted === false, 'the refusal must say persisted:false');
    assert(v.bytesUnchanged === true, 'start replaced the torn bytes');
    assert(v.open === false, 'a refused start left a phantom era open');
});

test('R49-E3 a refused persist never leaves a phantom era open', () => {
    const v = outJson(run(CLEAN_ERA + `
const stateStore = require('./lib/state-store');
stateStore.persist = () => false;
const era = require('./lib/era');
Promise.resolve(era.start('round 49 refused write')).then((out) => {
    const cur = era.current();
    console.log('OUT ' + JSON.stringify({
        out: { ok: out.ok, code: out.code, persisted: out.persisted, reason: out.reason || null },
        cur: { open: cur.open, code: cur.code }
    }));
});
`));
    assert(v.out.ok === false, 'a start that cannot persist must not answer ok');
    assert(v.out.code === 'E_STATE_WRITE', 'expected E_STATE_WRITE, got ' + v.out.code);
    assert(v.out.persisted === false, 'persisted should be false');
    assert(v.cur.open === false, 'the refused era is open in memory — a phantom line for every later fold');
    assert(v.cur.code === 'E_ERA_NONE', 'the refused era should simply be closed, got ' + v.cur.code);
});

test('R49-E4 a refused fold rolls its line back and answers persisted:false', () => {
    const v = outJson(run(CLEAN_ERA + `
const stateStore = require('./lib/state-store');
const era = require('./lib/era');
(async () => {
    const real = await era.start('round 49 fold probe');
    stateStore.persist = () => false;
    const folded = era.fold('escrow:hold', { amount: 5 });
    const cur = era.current();
    console.log('OUT ' + JSON.stringify({
        started: { ok: real.ok, persisted: real.persisted },
        folded: folded && typeof folded === 'object' ? { persisted: folded.persisted, code: folded.code } : folded,
        spendLines: cur.era ? cur.era.spend.length : null
    }));
})();
`));
    assert(v.started.ok === true && v.started.persisted === true, 'setup: the healthy start must persist');
    assert(v.folded && v.folded.persisted === false, 'a refused fold must answer persisted:false (got ' + JSON.stringify(v.folded) + ')');
    assert(v.folded.code === 'E_STATE_WRITE', 'expected E_STATE_WRITE, got ' + v.folded.code);
    assert(v.spendLines === 0, 'the refused fold stayed in memory (' + v.spendLines + ' lines)');
});

test('R49-E5 a refused archive write keeps the era open and answers ok:false (no lost rollup)', () => {
    const v = outJson(run(CLEAN_ERA + `
const stateStore = require('./lib/state-store');
const era = require('./lib/era');
(async () => {
    await era.start('round 49 close probe');
    stateStore.persist = () => false;
    const closed = await era.close({ next: 'try again' });
    const cur = era.current();
    console.log('OUT ' + JSON.stringify({
        closed: { ok: closed.ok, code: closed.code, persisted: closed.persisted, reason: closed.reason || null, hasRollup: !!closed.rollup },
        stillOpen: cur.open,
        eraIdKept: cur.open && closed.rollup ? cur.era.id === closed.rollup.id : null,
        list: era.list().length
    }));
})();
`));
    assert(v.closed.ok === false, 'a close that could not archive must not answer ok');
    assert(v.closed.persisted === false, 'persisted should be false');
    assert(v.closed.hasRollup === true, 'the computed rollup should be returned for a retry');
    assert(v.stillOpen === true, 'the era was destroyed by a close that did not persist');
    assert(v.eraIdKept === true, 'the still-open era is not the one that failed to close');
    assert(v.list === 0, 'the unpersisted rollup leaked into the in-memory archive');
});

test('R49-E6 CONTROL: a healthy start/fold/close round-trip is unchanged', () => {
    const v = outJson(run(CLEAN_ERA + `
const era = require('./lib/era');
(async () => {
    const started = await era.start('round 49 healthy probe');
    const folded = era.fold('escrow:hold', { amount: 5 });
    const opened = era.current();
    const closed = await era.close({ next: 'continuing' });
    const verified = closed.ok ? era.verify(closed.rollup.id) : { ok: false };
    const after = era.current();
    console.log('OUT ' + JSON.stringify({
        started: { ok: started.ok, persisted: started.persisted },
        folded: folded === true,
        lines: opened.era ? opened.era.spend.length : null,
        closed: { ok: closed.ok, persisted: closed.persisted, cleared: closed.cleared },
        verified: { ok: verified.ok, match: verified.match },
        afterOpen: after.open,
        listed: era.list().length
    }));
})();
`));
    assert(v.started.ok === true && v.started.persisted === true, 'healthy start must persist');
    assert(v.folded === true, 'healthy fold must answer true');
    assert(v.lines === 1, 'healthy fold did not record its line (' + v.lines + ')');
    assert(v.closed.ok === true && v.closed.persisted === true, 'healthy close must persist');
    assert(v.closed.cleared === true, 'healthy close must clear the current file');
    assert(v.verified.ok === true && v.verified.match === true, 'the archived rollup checksum must verify');
    assert(v.afterOpen === false, 'a closed era must not be open');
    assert(v.listed === 1, 'the archive should hold exactly the closed rollup (' + v.listed + ')');
});

console.log('');
if (results.failed) {
    console.log('FAILURES:');
    for (const f of failures) console.log('  - ' + f.name + ': ' + f.error);
    console.log(results.passed + ' passed, ' + results.failed + ' failed');
    process.exit(1);
}
console.log(results.passed + ' passed, 0 failed');
