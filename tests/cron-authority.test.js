'use strict';

/**
 * Scheduled authority pins (vant#638 — a timer is unattended authority).
 *
 * THE DEFECT this pins, measured on the pre-fix tree with `.scratch/probe638`:
 * a job scheduled by a `['canRead']`-only agent carried no creator, no
 * capability set and no expiry (`schedule()` dropped the `authority` option on
 * the floor, and `status()`/`list()` had no creator key at all), and when that
 * agent's set was emptied BEFORE the timer fired the handler still ran
 * (`ran:1, runs:1, lastOutcome:'ok', refusals:0`). A timer therefore ran with
 * whatever the process held at fire time, not with what its creator was ever
 * allowed to do.
 *
 * Now: a schedule record carries the creator, the granted set, the capability
 * the job needs and an expiry. `schedule()` refuses a capability the creator
 * does not hold (`E_CRON_AUTHORITY_DENIED`) and refuses to arm an agent-minted
 * grant it cannot audit (`E_CRON_AUTHORITY_UNAUDITED`); a fire is graded against
 * the creation-time snapshot INTERSECTED with the creator's current set, and a
 * lapsed grant refuses (`E_CRON_AUTHORITY_EXPIRED`) with a counted, emitted and
 * audited refusal.
 *
 * DISCRIMINATION. Measured against `git archive 10b3824e`: 16 of 16 pins fail
 * there, 16 of 16 pass here. This suite therefore has NO clean two-way
 * control, and says so instead of pretending otherwise: every pin's FIRST
 * assertion is its control value, and the assertions after it grade the new
 * field, which fails pre-fix by absence.
 *   Control first-assertions that hold on BOTH trees: A1 (the job is
 *      scheduled), A3 (`r.scheduled === true`), D1c (an operator job schedules
 *      while the ledger is down), B2c (a still-held grant's manual run answers
 *      `ok`), C1 (`vant cron list` exits 0 and lists the job), E1 (a legacy
 *      record still FIRES).
 *   The flips: A1/A1b/D3/B2/B2c fail pre-fix because `status()` carried no
 *      `authority` key at all; A2/D1/D2 because `schedule()` never refused
 *      anything (verdict `null`); A4/B1/B1b because a fire whose grant had
 *      lapsed, been revoked, or could not be read ran the handler anyway
 *      (`a fire above the creation-time grant ran the handler: expected 0, got
 *      1`); C1/C2 because the CLI printed no authority line and answered
 *      `Unknown cron command: grant`.
 *
 * The grant is graded at the JOB boundary; a handler's own lib calls are still
 * gated by the process posture and the sandbox (see the section note in
 * `lib/cron.js`). A record with no authority block stays a legacy job and keeps
 * firing — refusing those would stop every backup a stock install armed.
 *
 * Run: node tests/cron-authority.test.js   (VANT_BRAIN unset)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRATCH = require('./scratch-brain').scratchBrain('cronauth-' + Date.now().toString(36));

const REPO = path.resolve(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'cron.js');
const CRON = path.join(REPO, 'lib', 'cron.js');
const MCP = path.join(REPO, 'lib', 'mcp.js');
const BRAIN = path.join(REPO, 'lib', 'brain.js');
const INTERNAL = path.join(REPO, 'lib', 'agents', 'internal.js');
const AGENTS = path.join(REPO, 'lib', 'agents');
const SANDBOX = path.join(REPO, 'lib', 'sandbox.js');
const AUDIT = path.join(REPO, 'lib', 'audit.js');

let passed = 0;
const failures = [];

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(actual, expected, msg) {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error((msg || 'value') + ': expected ' + b + ', got ' + a);
}
async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + ((e && e.message) || String(e)));
        console.log('  \u2717 ' + name + ': ' + (((e && e.message) || String(e)).split('\n')[0]));
    }
}

// Spawn is deny-by-default on a stock sandbox; this suite mints crew agents to
// grade the creator's set (the delegation suite's own posture).
require(SANDBOX).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canExecute: true
});

const cron = require(CRON);
const brain = require(BRAIN);
const internal = require(INTERNAL);
const agents = require(AGENTS);
const audit = require(AUDIT);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STAMP = Date.now().toString(36);

/**
 * Read the ledger OFF DISK. `audit.search()` answers from a ledger snapshot
 * loaded before the fire, so a row this suite just wrote is invisible to it -
 * reading the file is the only honest way to prove the row landed.
 */
function rowsFor(id, kind) {
    const action = kind === 'grant' ? 'cron:grant' : 'cron:authority-refused';
    try {
        const file = path.join(process.cwd(), brain.getBrainPath(), '.audit.json');
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (parsed.entries || []).filter((e) => e && e.action === action && e.data && e.data.id === id);
    } catch (e) {
        return [];
    }
}

/** A child whose cwd is a throwaway models/ tree, so the repo's brains are untouched. */
function makeRoot(name) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-638-'));
    fs.mkdirSync(path.join(root, 'models', 'private', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'private', name, 'identity.md'), '# identity\n');
    fs.writeFileSync(path.join(root, 'models', 'state.json'), JSON.stringify({
        stack: [name], currentBrain: name, currentBrainType: 'private'
    }));
    return root;
}

function runRoot(root, body) {
    const env = Object.assign({}, process.env, { VANT_BRAIN: '' });
    delete env.VANT_BRAIN;
    return spawnSync(process.execPath, ['-e', body], {
        cwd: root, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env
    });
}

(async () => {
    console.log('\n\u23f1  SCHEDULED AUTHORITY (#638)\n');

    // ------------------------------------------------ Group A: the record

    const reader = agents.spawn({ name: 'c638-reader-' + STAMP, capabilities: ['canRead'] });
    assert(!reader.error, 'reader spawn refused: ' + JSON.stringify(reader));
    const writer = agents.spawn({ name: 'c638-writer-' + STAMP, capabilities: ['canRead', 'canWrite'] });
    assert(!writer.error, 'writer spawn refused: ' + JSON.stringify(writer));

    await check('A1 a schedule record carries the creator, the granted set, the needed capability and an expiry', () => {
        cron.schedule({
            id: 'a1', interval: 60000, handler: () => 'ok', brain: SCRATCH,
            authority: { creator: writer.id, capability: 'canWrite' }
        });
        const st = cron.status('a1');
        assert(st, 'the job was not scheduled');
        const a = st.authority;
        assert(a, 'status() carries no authority block');
        eq(a.creator, writer.id, 'creator');
        eq(a.capabilities, ['canRead', 'canWrite'], 'granted set (the creator\'s own)');
        eq(a.capability, 'canWrite', 'needed capability (as declared)');
        eq(a.legacy, false, 'legacy flag');
        assert(Number.isFinite(a.expiresAt) && a.expiresAt > Date.now(),
            'an agent-minted grant must carry a future expiry, got ' + JSON.stringify(a.expiresAt));
        assert(a.expiresAt <= Date.now() + (31 * 24 * 3600 * 1000),
            'the default agent grant is bounded at 30 days');
        eq(a.recorded, true, 'the grant row is not reported as recorded');
        assert(rowsFor('a1', 'grant').length === 1, 'the grant row did not land in the audit ledger');
    });

    await check('A1b a read-only creator may arm a job that DECLARES the read power (the set is the grant)', () => {
        const r = cron.schedule({
            id: 'a1b', interval: 60000, handler: () => 'ok', brain: SCRATCH,
            authority: { creator: reader.id, capability: 'canRead' }
        });
        eq(r.authority.capabilities, ['canRead'], 'granted set');
        eq(r.authority.capability, 'canRead', 'needed capability');
    });

    await check('A2 a creator cannot mint a job needing a capability it does not hold (and nothing is scheduled)', () => {
        let code = null;
        try {
            cron.schedule({
                id: 'a2', interval: 60000, handler: () => 'ok', brain: SCRATCH,
                authority: { creator: reader.id, capability: 'canWrite' }
            });
        } catch (e) { code = e.code; }
        eq(code, 'E_CRON_AUTHORITY_DENIED', 'schedule() verdict');
        eq(cron.status('a2'), null, 'a refused grant must not arm a job');
    });

    await check('A3 CONTROL: an operator job (ROOT) schedules whatever capability it declares', () => {
        const r = cron.schedule({ id: 'a3', interval: 60000, handler: () => 'ok', capability: 'canDeploy', brain: SCRATCH });
        assert(r && r.id === 'a3' && r.scheduled === true, 'operator schedule refused: ' + JSON.stringify(r));
        assert(r.authority, 'the operator grant is not reported on the envelope');
        eq(r.authority.capabilities, null, 'ROOT is null, never an empty set');
        eq(r.authority.expiresAt, null, 'an operator job carries no default expiry');
        eq(r.authority.recorded, true, 'the operator grant row did not land');
        assert(rowsFor('a3', 'grant').length === 1, 'the operator grant row is not on disk');
    });

    await check('D1 an agent-minted grant that cannot be audited is NOT armed (E_CRON_AUTHORITY_UNAUDITED)', () => {
        const realLog = audit.log;
        audit.log = (action, data) => {
            if (action === 'cron:grant') { const e = new Error('ledger down'); e.code = 'E_AUDIT_TEST'; throw e; }
            return realLog.call(audit, action, data);
        };
        let code = null;
        try {
            cron.schedule({
                id: 'd1', interval: 60000, handler: () => 'ok', brain: SCRATCH,
                authority: { creator: writer.id, capability: 'canWrite' }
            });
        } catch (e) { code = e.code; } finally { audit.log = realLog; }
        eq(code, 'E_CRON_AUTHORITY_UNAUDITED', 'schedule() verdict');
        eq(cron.status('d1'), null, 'an unaudited agent job must not be armed');
    });

    await check('D1c CONTROL: an operator job still schedules when the ledger is down, and says the row did not land', () => {
        const realLog = audit.log;
        audit.log = (action, data) => {
            if (action === 'cron:grant') { const e = new Error('ledger down'); e.code = 'E_AUDIT_TEST'; throw e; }
            return realLog.call(audit, action, data);
        };
        let r = null;
        try { r = cron.schedule({ id: 'd1c', interval: 60000, handler: () => 'ok', brain: SCRATCH }); }
        finally { audit.log = realLog; }
        assert(r && r.scheduled === true, 'an operator job must not be blocked by a ledger hiccup: ' + JSON.stringify(r));
        eq(r.authority.recorded, false, 'the unrecorded grant is not published');
        eq(r.authority.auditError, 'E_AUDIT_TEST', 'the audit failure is not named');
    });

    await check('D2 an unusable expiry request is refused, not silently dropped', () => {
        let code = null;
        try {
            cron.schedule({
                id: 'd2', interval: 60000, handler: () => 'ok', brain: SCRATCH,
                authority: { creator: writer.id, capability: 'canWrite', expiresAt: 'whenever' }
            });
        } catch (e) { code = e.code; }
        eq(code, 'E_CRON_AUTHORITY_INVALID', 'expiry verdict');
        eq(cron.status('d2'), null, 'a bad grant must not arm a job');
    });

    await check('D3 an explicit duration is honoured ("30d" is a future deadline, an absolute timestamp is kept)', () => {
        const r1 = cron.schedule({
            id: 'd3a', interval: 60000, handler: () => 'ok', brain: SCRATCH,
            authority: { creator: writer.id, capability: 'canWrite', expiresAt: '30d' }
        });
        const a1 = r1.authority;
        const span = a1.expiresAt - Date.now();
        assert(span > (29 * 24 * 3600 * 1000) && span <= (30 * 24 * 3600 * 1000),
            'a "30d" grant is not ~30 days out: ' + span + 'ms');
        const at = Date.now() + 5 * 60 * 1000;
        const r2 = cron.schedule({
            id: 'd3b', interval: 60000, handler: () => 'ok', brain: SCRATCH,
            authority: { creator: writer.id, capability: 'canWrite', expiresAt: at }
        });
        eq(r2.authority.expiresAt, at, 'an absolute deadline is kept as given');
    });

    // ------------------------------------- Group B: revocation, on the clock

    await check('B2 a revoked capability stops the fire (grant snapshot ∩ the creator\'s current set)', async () => {
        let ran = 0;
        cron.schedule({
            id: 'b2', interval: 1000, handler: () => { ran++; return 'ok'; }, brain: SCRATCH,
            authority: { creator: writer.id, capability: 'canWrite' }
        });
        eq(cron.status('b2').authority.capabilities, ['canRead', 'canWrite'], 'the grant snapshot');
        // Revoke the write power AFTER the job exists. Mutating the registry is
        // the only way to narrow an existing agent; `delegation.capsOf` reads it.
        const living = internal._agents.get(writer.id);
        assert(living, 'the writer is not in the crew registry');
        living.capabilities = ['canRead'];
        await sleep(1400);
        const st = cron.status('b2');
        eq(ran, 0, 'the handler ran after its creator lost the capability');
        eq(st.runs, 0, 'a refused fire is not a run');
        assert(st.refusals >= 1, 'the refusal was not counted');
        eq(st.lastOutcome, 'refused', 'the fire outcome');
        eq(st.authority.lastRefusal, 'E_CRON_AUTHORITY_DENIED', 'the refusal code on the operator surface');
        assert(rowsFor('b2', 'refused').length >= 1, 'the refusal was not written to the audit ledger');
    });

    await check('B2c CONTROL: a grant whose capability is still held runs', async () => {
        cron.schedule({
            id: 'b2c', interval: 60000, handler: () => 'ok', brain: SCRATCH,
            authority: { creator: writer.id, capability: 'canRead' }
        });
        // A manual run takes the SAME verdict a timer fire does, without the
        // clock: the control cannot flake on a 1 s timer under load.
        const r = await cron.run('b2c');
        assert(r && !r.error, 'a still-held grant refused: ' + JSON.stringify(r));
        eq(r.result, 'ok', 'the run result');
        const st = cron.status('b2c');
        eq(st.lastOutcome, 'ok', 'the run outcome');
        // the snapshot is the creator's set AT SCHEDULE TIME (narrowed by B2)
        eq(st.authority.capabilities, ['canRead'], 'grant snapshot');
    });

    // --------------------------------------------- Group C: the CLI surface

    await check('C1 `vant cron list` prints each job\'s authority and expiry', () => {
        const root = makeRoot('c638cli');
        const r = runRoot(root, `
            const cron = require(${JSON.stringify(CRON)});
            cron.schedule({ id: 'cli-job', interval: 60000, handler: () => 'ok' });
            process.argv = [process.execPath, 'bin/cron.js', 'list'];
            require(${JSON.stringify(BIN)});
        `);
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert(r.status === 0, 'the CLI exited ' + r.status + ': ' + out.slice(0, 400));
        assert(/cli-job/.test(out), 'the job is not listed: ' + out.slice(0, 400));
        assert(/authority: .*root \(needs canExecute\), no expiry/.test(out),
            'the authority line is missing or malformed: ' + out.slice(0, 500));
        fs.rmSync(root, { recursive: true, force: true });
    });

    await check('C2 `vant cron grant <id> --for 30d` renews a lapsed grant and names the operator', () => {
        const root = makeRoot('c638grant');
        const r = runRoot(root, `
            const cron = require(${JSON.stringify(CRON)});
            cron.restoreState({ jobs: [{
                id: 'g1', interval: 60000, enabled: true,
                handler: () => 'ok',
                authority: { creator: 'agent_lapsed', capabilities: ['canExecute'], capability: 'canExecute', grantedAt: Date.now() - 86400000, expiresAt: Date.now() - 60000 }
            }] });
            process.argv = [process.execPath, 'bin/cron.js', 'grant', 'g1', '--for', '30d', '--by', 'tester'];
            require(${JSON.stringify(BIN)});
        `);
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert(r.status === 0, 'the CLI exited ' + r.status + ': ' + out.slice(0, 400));
        assert(/Renewed job: g1/.test(out), 'no renewal was reported: ' + out.slice(0, 400));
        assert(/audit row: cron:grant written by tester/.test(out),
            'the renewal row was not reported: ' + out.slice(0, 500));
        fs.rmSync(root, { recursive: true, force: true });
    });

    // ------------------------------------ Group D: hostile restored records
    // `restoreState` is the path an edited on-disk record travels. It REMOVES
    // the live table, so these pins run last and each one restores its own job.

    await check('A4 a restored record whose capability exceeds its grant refuses to fire', async () => {
        let ran = 0;
        cron.restoreState({ jobs: [{
            id: 'a4', interval: 1000, enabled: true, brain: SCRATCH,
            handler: () => { ran++; return 'ok'; },
            authority: {
                creator: reader.id, known: true, capabilities: ['canRead'], capability: 'canWrite',
                grantedAt: Date.now(), expiresAt: Date.now() + 60000
            }
        }] });
        await sleep(1400);
        const st = cron.status('a4');
        eq(ran, 0, 'a fire above the creation-time grant ran the handler');
        eq(st.authority.lastRefusal, 'E_CRON_AUTHORITY_DENIED', 'the refusal code');
        eq(st.lastOutcome, 'refused', 'the fire outcome');
        assert(rowsFor('a4', 'refused').length >= 1, 'the refusal was not written to the audit ledger');
    });

    await check('B1 a lapsed grant refuses (counted, emitted, and recorded)', async () => {
        let ran = 0;
        cron.restoreState({ jobs: [{
            id: 'b1', interval: 1000, enabled: true, brain: SCRATCH,
            handler: () => { ran++; return 'ok'; },
            authority: {
                creator: 'agent_lapsed', known: false, capabilities: null, capability: 'canExecute',
                grantedAt: Date.now() - 7200000, expiresAt: Date.now() - 60000
            }
        }] });
        await sleep(1400);
        const st = cron.status('b1');
        eq(ran, 0, 'a lapsed grant fired');
        eq(st.refusals >= 1, true, 'the refusal was not counted');
        eq(st.authority.lastRefusal, 'E_CRON_AUTHORITY_EXPIRED', 'the refusal code');
        eq(st.authority.expired, true, 'the operator surface does not say the grant lapsed');
        assert(rowsFor('b1', 'refused').length >= 1, 'the refusal was not written to the audit ledger');
    });

    await check('B1b an expiry a record cannot read is EXPIRED, not unlimited (fail closed)', async () => {
        let ran = 0;
        cron.restoreState({ jobs: [{
            id: 'b1b', interval: 1000, enabled: true, brain: SCRATCH,
            handler: () => { ran++; return 'ok'; },
            authority: {
                creator: 'agent_tampered', known: false, capabilities: null, capability: 'canExecute',
                grantedAt: Date.now(), expiresAt: 'never'
            }
        }] });
        await sleep(1400);
        eq(ran, 0, 'an unreadable expiry bought the job an unlimited grant');
        eq(cron.status('b1b').authority.lastRefusal, 'E_CRON_AUTHORITY_EXPIRED', 'the refusal code');
    });

    await check('E1 CONTROL: a legacy record (no authority block) still fires, and is marked legacy', async () => {
        let ran = 0;
        cron.restoreState({ jobs: [{
            id: 'e1', interval: 1000, enabled: true, brain: SCRATCH,
            handler: () => { ran++; return 'ok'; }
        }] });
        await sleep(1400);
        const st = cron.status('e1');
        assert(ran >= 1, 'a legacy record stopped firing (ran=' + ran + ')');
        eq(st.authority.legacy, true, 'the legacy flag');
        eq(st.authority.creator, null, 'a legacy record names no creator');
    });

    // --------------------------- Group F: the MCP door names its caller (#638)
    // The gap the first pass named: `cron_schedule` passed no creator, so any
    // job minted through the door was ROOT. These pins drive the door's OWN
    // request context (`_requestAls.run`, the seam the HTTP door uses) so the
    // verdict is the door's, not a hand-built `creator` option.

    await check('F1 a door-minted job carries the caller the door verified', async () => {
        const mcp = require(MCP);
        const runner = agents.spawn({ name: 'c638-runner-' + STAMP, capabilities: ['canRead', 'canExecute'] });
        assert(!runner.error, 'runner spawn refused: ' + JSON.stringify(runner));
        const out = await mcp._requestAls.run(
            { verifiedCtx: { agentId: runner.id, userId: runner.id }, guest: null, token: null },
            () => mcp.execute('cron_schedule', { id: 'f1', interval: 60000 })
        );
        assert(out && out.authority, 'the door-minted job carries no authority block: ' + JSON.stringify(out));
        eq(out.authority.creator, runner.id, 'creator (a door-minted job was ROOT)');
        eq(out.authority.capabilities, ['canRead', 'canExecute'], 'the grant is the caller\'s own set');
        eq(cron.status('f1').authority.creator, runner.id, 'the operator surface does not name the caller');
    });

    await check('F2 a guest-identity door call cannot mint a ROOT job (it is named, then refused)', async () => {
        const mcp = require(MCP);
        let verdict = null;
        try {
            verdict = await mcp._requestAls.run(
                { verifiedCtx: { userId: 'guest:g638', agentId: null }, guest: { id: 'g638' }, token: null },
                () => mcp.execute('cron_schedule', { id: 'f2', interval: 60000 })
            );
        } catch (e) { verdict = e; }
        eq(verdict && verdict.code, 'E_CRON_AUTHORITY_DENIED', 'door verdict');
        assert(/guest:g638/.test(String(verdict.message)), 'the refusal does not name the caller: ' + (verdict && verdict.message));
        eq(cron.status('f2'), null, 'a guest-minted job was armed');
    });

    await check('F3 CONTROL: the operator lane (no verified caller) still mints a ROOT job', async () => {
        const mcp = require(MCP);
        const out = await mcp.execute('cron_schedule', { id: 'f3', interval: 60000 });
        assert(out && out.authority, 'the operator lane did not schedule: ' + JSON.stringify(out));
        eq(out.authority.capabilities, null, 'ROOT is null, never an empty set');
        eq(out.authority.known, false, 'the ambient operator name is not a crew agent');
    });

    cron.stop();

    console.log(passed + ' passed, ' + failures.length + ' failed');
    if (failures.length) {
        console.log('\n' + failures.join('\n'));
        process.exit(1);
    }
    process.exit(0);
})().catch((e) => {
    console.error('SUITE ERROR: ' + ((e && e.stack) || e));
    process.exit(1);
});
