/**
 * AUDIT ROUND 54 — a crash must not make the audit trail unwritable.
 *
 * Measured in this workspace: a runner restart killed a process mid-ledger
 * write, leaving `models/private/vant/.audit.json` torn. The reader correctly
 * refuses to overwrite unreadable bytes (round 50), but with no usable prefix
 * the whole trail then blocked every later log() until a human moved the file.
 *
 * What is pinned here:
 *   A1  recoverLedger() quarantines an unrecoverable ledger: the bytes are kept
 *       as `.corrupt-*` evidence, and the fresh trail's first row NAMES the
 *       break (evidence path, bytes, parse error).                                  [new]
 *   A2  before recovery, log() still refuses typed. Round 50's honesty is the
 *       control - recovery is explicit, never an automatic overwrite.               [control]
 *   A3  recovery does NOT touch a readable ledger, nor one whose tail the next
 *       log() can salvage; only the unrecoverable case is quarantined.              [new]
 *   A4  a killed writer never leaves a half-written ledger: the file on disk is
 *       absent or valid JSON with complete rows, and the next log() succeeds.       [property]
 *   A5  the refusal message names the recovery path, so the operator is not told
 *       to shell in with no alternative.                                            [new]
 *
 * Run: node tests/audit-round54-auditcrash.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r54audit' + Date.now().toString(36)
);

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

function brainDir() { return path.join(ROOT, 'models', 'private', SCRATCH_BRAIN); }
function ledgerPath() { return path.join(brainDir(), '.audit.json'); }

function resetBrain() {
    fs.rmSync(brainDir(), { recursive: true, force: true });
    fs.mkdirSync(brainDir(), { recursive: true });
}

function evidenceFiles() {
    return fs.readdirSync(brainDir()).filter((f) => f.includes('.audit.json.corrupt-'));
}

/** The measured shape: the envelope is gone, so no entry parses as a row. */
const UNRECOVERABLE = '    {\n      "timestamp": "2026-12-06T02:51:35.066Z",\n' +
    '      "action": "grant:persist",\n      "data": { "capability": "canExec" },\n' +
    '      "hash": "ad628dc12c6a02c3"\n    },\n    {\n      "timestamp": "2026-12-06T02:51:35.075Z",';

/** Two whole rows, then a third cut mid-string: salvageable by the next log(). */
function tornTail() {
    const row = (n) => JSON.stringify({
        timestamp: '2026-12-06T03:0' + n + ':00.000Z',
        action: 'state:persist', data: { n }, hash: 'feedface0000000' + n
    }, null, 2).split('\n').join('\n    ');
    return '{\n  "version": "1.0",\n  "entries": [\n    ' + row(1) + ',\n    ' + row(2) + ',\n    {\n      "timestamp": "2026-12-06T03:02:0';
}

(async () => {
    console.log('\n\u23f1 AUDIT ROUND 54 (AUDIT LEDGER CRASH) PINS\n');
    // The ledger resolves per call from the active brain; the scratch brain is
    // pointed at by VANT_BRAIN inside scratch-brain(), so require AFTER it.
    const audit = require('../lib/audit');

    await check('A1 recoverLedger() quarantines an unrecoverable ledger and names the break', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), UNRECOVERABLE);
        const bytes = fs.readFileSync(ledgerPath(), 'utf8');

        const verdict = audit.recoverLedger();
        assert(verdict && verdict.recovered === true, 'recovery did not run: ' + JSON.stringify(verdict));
        assert(verdict.quarantinedBytes === bytes.length,
            'the quarantined byte count is wrong: ' + verdict.quarantinedBytes + ' vs ' + bytes.length);

        const evidence = evidenceFiles();
        assert(evidence.length === 1, 'the torn bytes were not kept as evidence: ' + JSON.stringify(evidence));
        assert(fs.readFileSync(path.join(brainDir(), evidence[0]), 'utf8') === bytes,
            'the evidence copy is not the original bytes');

        const disk = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        assert(disk.entries.length === 1, 'the fresh trail is not one marker row: ' + disk.entries.length);
        const marker = disk.entries[0];
        assert(marker.action === 'audit:ledger-quarantined', 'the break is not named in the trail: ' + marker.action);
        assert(typeof marker.data.evidence === 'string' && marker.data.evidence.endsWith(evidence[0]),
            'the marker does not name the evidence path: ' + marker.data.evidence);
        assert(marker.data.bytes === bytes.length, 'the marker does not carry the discarded byte count');
        assert(typeof marker.hash === 'string' && marker.hash.length > 0, 'the marker row has no hash');

        // And the trail is writable again.
        const row = audit.log('r54.after.recovery', { ok: true });
        assert(row && row.action === 'r54.after.recovery', 'log() still refuses after recovery');
        const after = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        assert(after.entries.length === 2, 'the new row did not land: ' + after.entries.length);
        assert(after.entries[1].action === 'r54.after.recovery', 'the new row is not the last row');
    });

    await check('A2 CONTROL: before recovery, log() refuses typed instead of overwriting', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), UNRECOVERABLE);
        const bytes = fs.readFileSync(ledgerPath(), 'utf8');
        let code = null;
        try { audit.log('r54.should.refuse', {}); } catch (e) { code = e.code || e.message; }
        assert(code === 'E_AUDIT_LEDGER_CORRUPT', 'log() did not refuse typed: ' + code);
        assert(fs.readFileSync(ledgerPath(), 'utf8') === bytes, 'the unreadable bytes were overwritten');
    });

    await check('A3 recovery leaves readable and salvageable ledgers alone', async () => {
        resetBrain();
        // readable: three rows, nothing to repair.
        const healthy = {
            version: '1.0',
            entries: [1, 2, 3].map((n) => ({
                timestamp: '2026-12-06T04:0' + n + ':00.000Z',
                action: 'state:persist', data: { n }, hash: 'cafebabe0000000' + n
            }))
        };
        fs.writeFileSync(ledgerPath(), JSON.stringify(healthy, null, 2));
        const before = fs.readFileSync(ledgerPath(), 'utf8');
        const r1 = audit.recoverLedger();
        assert(r1.recovered === false && r1.reason === 'readable',
            'a readable ledger was quarantined: ' + JSON.stringify(r1));
        assert(r1.entries === 3, 'the readable entry count is wrong: ' + r1.entries);
        assert(fs.readFileSync(ledgerPath(), 'utf8') === before, 'a readable ledger was rewritten');
        assert(evidenceFiles().length === 0, 'a readable ledger produced corrupt evidence');

        // salvageable: the next log() heals it, so recovery must not throw the
        // tail away now.
        fs.writeFileSync(ledgerPath(), tornTail());
        const torn = fs.readFileSync(ledgerPath(), 'utf8');
        const r2 = audit.recoverLedger();
        assert(r2.recovered === false && r2.reason === 'salvageable',
            'a salvageable ledger was quarantined: ' + JSON.stringify(r2));
        assert(r2.entries === 2, 'the salvageable entry count is wrong: ' + r2.entries);
        assert(fs.readFileSync(ledgerPath(), 'utf8') === torn, 'a salvageable ledger was rewritten');
        assert(evidenceFiles().length === 0, 'a salvageable ledger produced corrupt evidence');

        // force opts out and quarantines anyway (an operator's explicit choice).
        const r3 = audit.recoverLedger({ force: true });
        assert(r3.recovered === true, 'force did not quarantine a salvageable ledger: ' + JSON.stringify(r3));
        assert(evidenceFiles().length === 1, 'force did not keep the bytes as evidence');
    });

    await check('A4 a killed writer leaves a readable ledger and the trail stays writable', async () => {
        resetBrain();
        // Seed one complete row so the interesting case is "old content must
        // survive", not just "file may be absent".
        audit.log('r54.before.crash', { seed: true });

        const script = `
            const audit = require(${JSON.stringify(path.join(ROOT, 'lib', 'audit.js'))});
            const payload = 'x'.repeat(4000);
            (async () => {
                for (let i = 0; ; i++) {
                    audit.log('r54.crash', { i, payload });
                    await new Promise((r) => setImmediate(r)); // yield so the kill can land
                }
            })().catch((e) => { console.error(e && e.message); process.exit(3); });
        `;
        const run = spawnSync(process.execPath, ['-e', script], {
            cwd: ROOT,
            encoding: 'utf8',
            // SIGKILL: a sync logging loop cannot be talked down by SIGTERM.
            timeout: 700,
            killSignal: 'SIGKILL',
            env: { ...process.env, VANT_BRAIN: SCRATCH_BRAIN, VANT_GATE_QUIET: '1' }
        });
        assert(run.status === 3 ? false : true, 'the writer child failed on its own: ' + String(run.stderr).slice(0, 200));

        const content = fs.existsSync(ledgerPath()) ? fs.readFileSync(ledgerPath(), 'utf8') : null;
        if (content !== null) {
            let disk = null;
            try { disk = JSON.parse(content); } catch (e) {
                throw new Error('a killed writer left a torn ledger (' + e.message + '): ' + content.slice(0, 120));
            }
            assert(disk && Array.isArray(disk.entries), 'the killed ledger has no entries array');
            for (const row of disk.entries) {
                assert(row && typeof row.timestamp === 'string' && typeof row.action === 'string'
                    && typeof row.hash === 'string', 'a killed write left an incomplete row: ' + JSON.stringify(row).slice(0, 120));
            }
            assert(disk.entries.some((r) => r.action === 'r54.before.crash'),
                'the seeded row was lost by the killed write');
        }

        // The requirement: after a crash, the trail is writable again WITHOUT a
        // human. The killed writer left its ledger lock behind; the lock module
        // reclaims it once the stale window passes, so a writer that arrives
        // inside that window gets a typed LOCK_TIMEOUT (never a corrupt-ledger
        // refusal) and a retry succeeds. Bound the wait and name the delay.
        const started = Date.now();
        let row = null, lastError = null, attempts = 0;
        while (Date.now() - started < 15000) {
            attempts++;
            try {
                row = audit.log('r54.after.kill', { ok: true, attempt: attempts });
                break;
            } catch (e) {
                lastError = e;
                assert(e && e.code === 'LOCK_TIMEOUT',
                    'a post-crash write failed for a reason other than the stale lock: ' + (e && (e.code || e.message)));
                await new Promise((r) => setTimeout(r, 500));
            }
        }
        assert(row && row.action === 'r54.after.kill',
            'log() never recovered after a killed writer (' + attempts + ' attempts, last: ' +
            (lastError && lastError.message) + ')');
        const final = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        assert(final.entries.some((r) => r.action === 'r54.after.kill'), 'the post-crash row did not land');
        assert(final.entries.some((r) => r.action === 'r54.before.crash'), 'the pre-crash row was lost');
        console.log('    (trail writable ' + Math.round((Date.now() - started) / 100) / 10 + 's after the kill, attempt ' + attempts + ')');
    });

    await check('A5 the refusal names the recovery path', async () => {
        resetBrain();
        fs.writeFileSync(ledgerPath(), UNRECOVERABLE);
        let message = '';
        try { audit.getLedger(); } catch (e) { message = e.message; }
        assert(message.includes('E_AUDIT_LEDGER_CORRUPT') || message.length > 0, 'no refusal message');
        assert(/recoverLedger\(\)/.test(message), 'the refusal does not name recoverLedger(): ' + message);
        assert(/\.corrupt-/.test(message), 'the refusal does not say the bytes are kept as evidence: ' + message);
    });

    console.log('\n=== ' + passed + ' passed, ' + failed + ' failed ===');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
