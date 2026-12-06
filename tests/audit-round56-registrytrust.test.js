/**
 * Audit round 56 — the registry's other trust surface, and the writes it never
 * read back.
 *
 *   R56-1  an unreadable trust ledger is a typed REFUSAL, not a crash out of
 *          register() (fail closed: no quarantine answer, no registration)
 *   R56-2  register() answers the durability of its OWN row (the round-53 fix
 *          covered only the trust write, which was the second half)
 *   R56-3  remove() answers it too - a refused removal write comes back on the
 *          next hydrate, so `{removed:true}` alone was a claim with no receipt
 *   R56-4  control: a landed write still answers queued -> persisted:true
 *
 * Run: node tests/audit-round56-registrytrust.test.js
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH_BRAIN = require('./scratch-brain').scratchBrain(
    'r56reg' + Date.now().toString(36)
);

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  \u2713 ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  \u2717 ${name}: ${String(e && e.message || e).split('\n')[0]}`);
        });
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

async function main() {
    const registry = require(path.join(ROOT, 'lib', 'registry'));
    const trust = require(path.join(ROOT, 'lib', 'trust'));
    const STATE_STORE = require(path.join(ROOT, 'lib', 'state-store'));

    const uniq = (n) => 'r56-' + n + '-' + Math.random().toString(36).slice(2, 8);

    // ---------- R56-1: a corrupt trust ledger must refuse, not crash ----------
    await test('R56-1 registry: an unreadable quarantine answer refuses the registration', async () => {
        const name = uniq('quarantine');
        const orig = trust.isQuarantined;
        trust.isQuarantined = () => {
            const e = new Error('trust ledger is unreadable');
            e.code = 'E_TRUST_LEDGER_CORRUPT';
            throw e;
        };
        let r;
        try {
            r = await registry.register({ name, type: 'Assistant', purpose: 'probe' });
        } finally {
            trust.isQuarantined = orig;
        }
        assert(r && r.registered === false, 'an unreadable trust ledger registered the agent: ' + JSON.stringify(r));
        assert(r.reason === 'trust_unreadable', 'reason did not name the unreadable ledger: ' + JSON.stringify(r));
        assert(r.code === 'E_TRUST_LEDGER_CORRUPT', 'code did not survive: ' + JSON.stringify(r));
        assert(r.trustChecked === false, 'the answer did not say the check failed: ' + JSON.stringify(r));
        assert(!registry.get(name), 'the agent entered the registry after a failed quarantine check');
    });

    // ---------- R56-2: register's own row has a durability answer ----------
    await test('R56-2 registry: register() reports its own row\'s persist verdict', async () => {
        const name = uniq('register');
        const orig = STATE_STORE.persistMergedResult;
        STATE_STORE.persistMergedResult = () => Promise.resolve({
            ok: false, reason: 'write-failed', code: 'E_STATE_WRITE'
        });
        let r;
        try {
            r = await registry.register({ name, type: 'Assistant', purpose: 'probe' });
        } finally {
            STATE_STORE.persistMergedResult = orig;
        }
        assert(r && r.registered === true, 'the control registration was refused: ' + JSON.stringify(r));
        assert(r.persisted === 'queued', 'no queued durability face on the register answer: ' + JSON.stringify(r));
        assert(r.settled && typeof r.settled.then === 'function', 'no settled promise on the register answer');
        const settled = await r.settled;
        assert(settled && settled.persisted === false, 'a refused row write was reported as landed: ' + JSON.stringify(settled));
        assert(settled.code === 'E_STATE_WRITE', 'the refusal code was lost: ' + JSON.stringify(settled));
    });

    // ---------- R56-3: remove's own row ----------
    await test('R56-3 registry: remove() reports its own row\'s persist verdict', async () => {
        const name = uniq('remove');
        const seeded = await registry.register({ name, type: 'Assistant', purpose: 'probe' });
        assert(seeded && seeded.registered === true, 'seed registration failed: ' + JSON.stringify(seeded));
        if (seeded.settled) await seeded.settled;

        const orig = STATE_STORE.persistMergedResult;
        STATE_STORE.persistMergedResult = () => Promise.resolve({
            ok: false, reason: 'write-failed', code: 'E_STATE_WRITE'
        });
        let r;
        try {
            r = registry.remove(name);
        } finally {
            STATE_STORE.persistMergedResult = orig;
        }
        assert(r && r.removed === true, 'the control removal did not happen: ' + JSON.stringify(r));
        assert(r.persisted === 'queued', 'no queued durability face on the remove answer: ' + JSON.stringify(r));
        const settled = await r.settled;
        assert(settled && settled.persisted === false, 'a refused removal write was reported as landed: ' + JSON.stringify(settled));
        assert(settled.code === 'E_STATE_WRITE', 'the refusal code was lost: ' + JSON.stringify(settled));
    });

    // ---------- R56-4: control - a landed write still reports landed ----------
    await test('R56-4 control: a landed register/remove answers persisted:true', async () => {
        const name = uniq('landed');
        const r = await registry.register({ name, type: 'Assistant', purpose: 'probe' });
        assert(r && r.registered === true, 'registration failed: ' + JSON.stringify(r));
        const rs = await r.settled;
        assert(rs && rs.persisted === true, 'a landed row write was reported refused: ' + JSON.stringify(rs));
        assert(r.persisted === 'queued', 'unexpected sync face: ' + JSON.stringify(r));

        const d = registry.remove(name);
        const ds = await d.settled;
        assert(d.removed === true && ds.persisted === true, 'a landed removal was reported refused: ' + JSON.stringify({ d, ds }));
    });

    console.log('\n=== round 56 registry trust: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
    console.log('SCRATCH_BRAIN=' + SCRATCH_BRAIN);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error('R56 runner failed:', e && e.stack || e);
    process.exit(1);
});
