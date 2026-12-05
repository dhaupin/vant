#!/usr/bin/env node
/**
 * Audit round 34 pins - the lease FILE is the same secret as its status row.
 *
 * Round 32 stopped returning the ownership token from brainLockStatus(), but
 * the lease at models/private/.locks/.lock-<brain>.json still held it in
 * plaintext with whatever mode the write produced (typically 0644): any local
 * user could read the string that authorises a release, and list the dir.
 *
 *   R34-1  a fresh lease file is 0600                       (pre-fix: 0644)
 *   R34-2  a legacy 0644 lease is still usable AND is tightened to 0600 by the
 *          next acquire/refresh                             (pre-fix: stays 0644)
 *   R34-3  a refresh keeps 0600
 *   R34-4  CONTROL: contention still refuses, status still redacts the token,
 *          and the holder can still release
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round34-leasefile.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');

const NAME = scratchBrain('r34lease-' + Date.now().toString(36));
const AGENT = 'r34-agent-' + Date.now().toString(36);
const OTHER = 'r34-other-' + Date.now().toString(36);
const TTL = 60000;

process.env.VANT_AGENT_ID = AGENT;

const lock = require('../lib/brain-lock');

const LEASE_DIR = path.join(ROOT, 'models', 'private', '.locks');
const leaseFile = (name) => path.join(LEASE_DIR, '.lock-' + name + '.json');
const modeOf = (p) => fs.statSync(p).mode & 0o777;
const cleanup = () => {
    try { fs.unlinkSync(leaseFile(NAME)); } catch (e) { /* absent */ }
};
cleanup();
process.once('exit', () => { cleanup(); delete process.env.VANT_AGENT_ID; });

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

(async () => {
    await check('R34-1 a fresh lease file is mode 0600', async () => {
        process.env.VANT_AGENT_ID = AGENT;
        const r = await lock.acquireBrainLockResult(AGENT, TTL, { brain: NAME });
        assert.strictEqual(r.state, 'acquired',
            'the fixture did not acquire: ' + JSON.stringify(r));
        const file = leaseFile(NAME);
        assert.ok(fs.existsSync(file), 'no lease file was written: ' + file);
        assert.strictEqual(modeOf(file), 0o600,
            'the lease file is mode 0' + modeOf(file).toString(8) + ', expected 0600');
        assert.ok(fs.existsSync(LEASE_DIR), 'the lease dir is missing');
        assert.strictEqual(modeOf(LEASE_DIR), 0o700,
            'the lease dir is mode 0' + modeOf(LEASE_DIR).toString(8) + ', expected 0700');
        const rel = await lock.releaseBrainLock(AGENT, r.token, { brain: NAME });
        assert.strictEqual(rel.success, true, 'release failed: ' + JSON.stringify(rel));
    });

    await check('R34-2 a legacy 0644 lease is usable and tightened by the next acquire', async () => {
        process.env.VANT_AGENT_ID = AGENT;
        const token = 'legacy-token-' + Date.now().toString(36);
        const body = JSON.stringify({
            token,
            agentId: AGENT,
            timestamp: Date.now(),
            timeout: TTL,
            attempt: 0,
            pid: process.pid,
            hostname: os.hostname()
        }, null, 2) + '\n---\n' + token;
        fs.mkdirSync(LEASE_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(leaseFile(NAME), body, { mode: 0o644 });
        fs.chmodSync(leaseFile(NAME), 0o644);
        assert.strictEqual(modeOf(leaseFile(NAME)), 0o644, 'the fixture could not place a 0644 lease');

        const r = await lock.acquireBrainLockResult(AGENT, TTL, { brain: NAME });
        assert.strictEqual(r.state, 'refreshed',
            'a 0644 lease was not usable by its holder: ' + JSON.stringify(r));
        assert.strictEqual(r.token, token,
            'the refresh did not keep the file token stable: ' + JSON.stringify(r.token));
        assert.strictEqual(modeOf(leaseFile(NAME)), 0o600,
            'the legacy lease stayed mode 0' + modeOf(leaseFile(NAME)).toString(8));
        const rel = await lock.releaseBrainLock(AGENT, token, { brain: NAME });
        assert.strictEqual(rel.success, true, 'release of the adopted lease failed: ' + JSON.stringify(rel));
    });

    await check('R34-3 a refresh keeps 0600', async () => {
        process.env.VANT_AGENT_ID = AGENT;
        const first = await lock.acquireBrainLockResult(AGENT, TTL, { brain: NAME });
        assert.strictEqual(first.state, 'acquired', 'first acquire: ' + JSON.stringify(first));
        fs.chmodSync(leaseFile(NAME), 0o640);   // simulate outer churn
        const second = await lock.acquireBrainLockResult(AGENT, TTL, { brain: NAME });
        assert.strictEqual(second.state, 'refreshed', 'second acquire: ' + JSON.stringify(second));
        assert.strictEqual(modeOf(leaseFile(NAME)), 0o600,
            'a refresh left the lease at 0' + modeOf(leaseFile(NAME)).toString(8));
        const rel = await lock.releaseBrainLock(AGENT, second.token, { brain: NAME });
        assert.strictEqual(rel.success, true, 'release failed: ' + JSON.stringify(rel));
    });

    await check('R34-4 CONTROL: contention, token redaction and release are unchanged', async () => {
        process.env.VANT_AGENT_ID = AGENT;
        const mine = await lock.acquireBrainLockResult(AGENT, TTL, { brain: NAME });
        assert.strictEqual(mine.state, 'acquired', 'holder acquire: ' + JSON.stringify(mine));

        process.env.VANT_AGENT_ID = OTHER;
        const theirs = await lock.acquireBrainLockResult(OTHER, TTL, { brain: NAME });
        assert.notStrictEqual(theirs.state, 'acquired',
            'a peer acquired a live lease: ' + JSON.stringify(theirs));
        assert.ok(!theirs.token, 'a refused acquire returned a token: ' + JSON.stringify(theirs.token));

        const st = lock.brainLockStatus({ brain: NAME });
        assert.strictEqual(st.token, undefined,
            'status still returns the ownership token: ' + JSON.stringify(st).slice(0, 200));
        assert.strictEqual(st.tokenRedacted, true,
            'status does not say the token was redacted: ' + JSON.stringify(st).slice(0, 200));

        process.env.VANT_AGENT_ID = AGENT;
        const rel = await lock.releaseBrainLock(AGENT, mine.token, { brain: NAME });
        assert.strictEqual(rel.success, true, 'the holder could not release: ' + JSON.stringify(rel));
        const after = lock.brainLockStatus({ brain: NAME });
        // An absent lease answers null (the module's own contract), so the
        // release check must accept that as "gone".
        assert.ok(after === null || !after.agentId || after.state !== 'held',
            'the lease survived its holder\'s release: ' + JSON.stringify(after).slice(0, 160));
    });

    cleanup();
    delete process.env.VANT_AGENT_ID;

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
