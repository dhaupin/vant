#!/usr/bin/env node
/**
 * Audit round 26 pins - the org chart's capability gate.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round26-teams.test.js
 *
 *   R26-T1  a STOCK (untouched) sandbox creates an org — the static verdict
 *           used to refuse every teams write on a fresh install — and the
 *           "sandbox not configured" advisory prints at most once across
 *           several writes.            [discriminating]
 *   R26-T2  an EXPLICITLY configured canWrite:false still refuses, with the
 *           existing typed shape, and the refused row never lands in the
 *           roster.                    [discriminating, both directions]
 *   R26-T3  CONTROL: a permitted sandbox still creates org -> dept -> team
 *           and the roster reads back.
 */

'use strict';

// Mint (and reap on exit) a throwaway brain; the call's side effect is what
// this suite needs, so nothing is assigned.
require('./scratch-brain').scratchBrain('r26teams' + Date.now().toString(36));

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

(async () => {
    const teams = require('../lib/teams');
    const sandbox = require('../lib/sandbox');
    const sb = sandbox.defaultSandbox;
    assert(sb, 'no default sandbox in this process');

    await check('R26-T1 a stock sandbox creates orgs, with at most one advisory', async () => {
        assert(sb._explicitlyConfigured !== true,
            'the sandbox was already explicitly configured before this pin; the stock posture cannot be graded');

        const warns = [];
        const origWarn = console.warn;
        console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
        let first, second;
        try {
            first = teams.createOrg('R26 Stock Org One');
            second = teams.createOrg('R26 Stock Org Two');
        } finally {
            console.warn = origWarn;
        }

        assert(first && !first.error, 'a stock sandbox refused an org write: ' + JSON.stringify(first));
        assert(second && !second.error, 'the second stock org write was refused: ' + JSON.stringify(second));
        assert(teams.listOrgs().some(o => o.id === first.id), 'the org did not land in the roster');

        const advisories = warns.filter(w => /Sandbox not configured/i.test(w));
        assert(advisories.length <= 1,
            'the unconfigured-sandbox advisory printed ' + advisories.length + ' times (expected at most one)');
    });

    await check('R26-T2 an explicitly configured deny still refuses, typed, and lands nothing', async () => {
        const before = teams.listOrgs().length;
        sb.setCapabilities({ canWrite: false });
        try {
            const refused = teams.createOrg('R26 Denied Org');
            assert(refused && refused.error,
                'an explicitly denied sandbox created an org: ' + JSON.stringify(refused));
            assert(refused.code === 'E_SANDBOX',
                'the refusal code drifted: ' + refused.code + ' (' + refused.error + ')');
            assert(/Capability denied/.test(refused.error),
                'the refusal message drifted: ' + refused.error);
            assert(!teams.listOrgs().some(o => o.name === 'R26 Denied Org'),
                'the refused org landed in the roster');
            assert(teams.listOrgs().length === before, 'a refused write changed the roster size');
        } finally {
            sb.setCapabilities({ canRead: true, canWrite: true });
        }
    });

    await check('R26-T3 CONTROL: org -> dept -> team still creates and reads back', async () => {
        const org = teams.createOrg('R26 Control Org');
        assert(org && !org.error, 'org create failed: ' + JSON.stringify(org));

        const dept = teams.createDept('R26 Control Dept', { org: org.id });
        assert(dept && !dept.error, 'dept create failed: ' + JSON.stringify(dept));

        const team = teams.createTeam('R26 Control Team', { dept: dept.id });
        assert(team && !team.error, 'team create failed: ' + JSON.stringify(team));

        const listed = teams.listOrgs().find(o => o.id === org.id);
        assert(listed, 'the created org is not listed');
        assert(teams.getOrg(org.id), 'getOrg did not return the created org');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
