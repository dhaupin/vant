#!/usr/bin/env node
/**
 * Audit round 60 - teams: a restored row must be deletable, a refused delete
 * must not eat its cascade, and a partial update must not rewrite identity.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round60-teams-tombstone.test.js
 *
 * THE CARRIED FINDING: "teams partial-payload tombstone gap". Measured on
 * the pre-fix tree, three defects in lib/teams.js:
 *
 *   D1 (tombstone) - restoreState() installed rows without noting them seen.
 *      The next _saveTeams() hydrates the store, sees an id it never saw and
 *      not in memory (just deleted), and re-adopts it. `deleteTeam` therefore
 *      answered `{deleted:true}` while the team was still readable in memory
 *      AND still on disk. Every horcrux restore armed this.
 *   D2 (partial rollback) - deleteTeam snapshotted the model AFTER deleting the
 *      team's roles and assignments, so a fail-closed save refusal restored
 *      the team only: the caller got E_SAVE_REFUSED ("nothing persisted") while
 *      the roles and members were already gone from memory.
 *   D3 (partial payload) - updateOrg Object.assign'd the payload verbatim, so
 *      `{id}` rewrote the record's identity (map key vs entity id diverge and
 *      the next hydrate adopts it as a SECOND org) and a blank name was stored.
 *   D4 (shared budget) - createOrg/createDept/createTeam metered ONE 'global'
 *      counter with three different maxima, so ten dept creates exhausted the
 *      org budget and a fresh `createOrg` was refused a rate limit it never
 *      spent. (This suite hit D4 at pin P5 while writing P1-P8.)
 *
 *   P1  a team deleted after restoreState is gone from memory AND disk
 *   P2  a team created in this process still deletes for real (CONTROL)
 *   P3  an org deleted after restoreState is gone, cascade included
 *   P4  a refused save keeps the team's roles and members (rollback is whole)
 *   P5  a successful delete still removes the cascade (CONTROL, no over-reach)
 *   P6  updateOrg cannot rewrite the record's id/created
 *   P7  a normal partial update still lands (CONTROL)
 *   P8  updateOrg refuses a blank name and stores nothing
 *   P9  dept creates do not exhaust the org creation budget
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r60-teams-'));
const STORE_FILE = path.join(STORE_DIR, 'teams.json');
process.on('exit', () => { try { fs.rmSync(STORE_DIR, { recursive: true, force: true }); } catch (e) { /* best effort */ } });

// The store override MUST be set before lib/teams loads (its module init
// hydrates), and config.set is a runtime flag with top get() precedence.
const config = require(path.join(ROOT, 'lib', 'config'));
config.set('teams.store', STORE_FILE);

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
sudo.createTask('r60-teams', ['read', 'write', 'spawn']);
sandbox.setScopes(['read', 'write', 'spawn']);
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });

const teams = require(path.join(ROOT, 'lib', 'teams'));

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

function disk() {
    if (!fs.existsSync(STORE_FILE)) return null;
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
}

// The teams rate limiter is a 60s sliding window keyed per operation and has
// no reset seam. Each pin moves the clock past every window so a pin measures
// its own write, never the previous pin's spend.
let _clockOffset = 0;
const _realNow = Date.now;
Date.now = () => _realNow() + _clockOffset;

function reset() {
    _clockOffset += 61000;
    // (round 82) A deliberate clock step is not a jump to refuse: the escrow
    // spend-rate window asks `lib/clock-guard.js` now, so the harness tells the
    // guard the new reading is its baseline. Without this the guard reads the
    // suite's own 61s step as an untrusted clock and the check refuses.
    require(path.join(ROOT, 'lib', 'escrow'))._resetEscrowClockGuard();
    teams._resetHydration();
    fs.rmSync(STORE_FILE, { force: true });
}

/** Build one complete model and return its ids. */
function build(prefix) {
    const org = teams.createOrg(prefix + ' Org');
    const dept = teams.createDept(prefix + ' Dept', { org: org.id });
    const team = teams.createTeam(prefix + ' Team', { dept: dept.id });
    const role = teams.createRole(prefix + ' Role', { team: team.id });
    const assignment = teams.assign('agent_' + prefix.toLowerCase(), { team: team.id, role: role.name });
    for (const [what, r] of [['org', org], ['dept', dept], ['team', team], ['role', role], ['assignment', assignment]]) {
        assert(r && r.id || (r && r.agentId), 'setup: ' + what + ' was not created: ' + JSON.stringify(r));
    }
    return { org: org.id, dept: dept.id, team: team.id, role: role.id, agent: assignment.agentId };
}

(async () => {
    await check('P1 a team deleted after restoreState is gone from memory AND disk', async () => {
        reset();
        const m = build('P1');
        const snap = teams.gatherState();
        teams._resetHydration();                    // a fresh process (horcrux restore)
        const restored = teams.restoreState(snap);
        assert(restored.restored === true, 'setup: restoreState refused its own snapshot: ' + JSON.stringify(restored));

        const del = await teams.deleteTeam(m.team);
        assert(del && del.deleted === true, 'the delete did not answer deleted:true: ' + JSON.stringify(del));
        assert(!teams.getTeam(m.team), 'the delete answered success but the team is STILL READABLE in memory');
        const onDisk = (disk() || {}).teams || [];
        assert(!onDisk.some(t => t.id === m.team), 'the delete answered success but the team is STILL ON DISK');
    });

    await check('P2 a team created in this process still deletes for real (CONTROL)', async () => {
        reset();
        const m = build('P2');
        const del = await teams.deleteTeam(m.team);
        assert(del && del.deleted === true, 'the delete did not answer deleted:true');
        assert(!teams.getTeam(m.team), 'a plain delete left the team in memory');
        assert(!((disk() || {}).teams || []).some(t => t.id === m.team), 'a plain delete left the team on disk');
    });

    await check('P3 an org deleted after restoreState is gone, cascade included', async () => {
        reset();
        const m = build('P3');
        const snap = teams.gatherState();
        teams._resetHydration();
        teams.restoreState(snap);

        const del = await teams.deleteOrg(m.org);
        assert(del && del.deleted === true, 'the org delete did not answer deleted:true: ' + JSON.stringify(del));
        assert(!teams.getOrg(m.org), 'the org is still readable after a restore + delete');
        const onDisk = disk() || {};
        assert(!(onDisk.orgs || []).some(o => o.id === m.org), 'the org is still on disk');
        assert(!(onDisk.depts || []).some(d => d.id === m.dept), 'the dept cascade is still on disk');
        assert(!(onDisk.teams || []).some(t => t.id === m.team), 'the team cascade is still on disk');
    });

    await check('P4 a refused save keeps the team\'s roles and members', async () => {
        reset();
        const m = build('P4');
        // Force every save to fail: the store path becomes a directory, so the
        // atomic rename answers EISDIR and _saveTeams reports write-failed.
        fs.rmSync(STORE_FILE, { force: true });
        fs.mkdirSync(STORE_FILE);
        try {
            const del = await teams.deleteTeam(m.team);
            assert(del && del.code === 'E_SAVE_REFUSED', 'the refused delete did not surface E_SAVE_REFUSED: ' + JSON.stringify(del));
            assert(teams.getTeam(m.team), 'the team was not rolled back');
            assert(teams.getRole(m.role), 'a REFUSED delete still destroyed the team\'s role (rollback was partial)');
            assert(teams.getAssignment(m.agent), 'a REFUSED delete still destroyed the team\'s member assignment');
        } finally {
            fs.rmSync(STORE_FILE, { recursive: true, force: true });
        }
    });

    await check('P5 a successful delete still removes the cascade (CONTROL)', async () => {
        reset();
        const m = build('P5');
        await teams.deleteTeam(m.team);
        assert(!teams.getRole(m.role), 'a successful team delete left its role behind');
        assert(!teams.getAssignment(m.agent), 'a successful team delete left its member assignment behind');
    });

    await check('P6 updateOrg cannot rewrite the record id or created', async () => {
        reset();
        const org = teams.createOrg('P6 Org');
        // Capture the identity BEFORE the call: updateOrg returns the stored
        // object itself, so a pre-fix in-place rewrite also changes `org.id`
        // and an aliased comparison would pass on the broken code.
        const originalId = org.id;
        const originalCreated = org.created;
        const out = await teams.updateOrg(originalId, { id: 'org_hijacked', created: 1, desc: 'patched' });
        assert(out && out.id === originalId, 'the update rewrote the org id: ' + JSON.stringify(out && out.id));
        assert(out.created === originalCreated, 'the update rewrote created');
        assert(out.desc === 'patched', 'the update dropped the field it was asked to change');
        const row = ((disk() || {}).orgs || []).find(o => o.id === originalId);
        assert(row && row.desc === 'patched', 'the update did not persist the new desc under the real id');
        assert(((disk() || {}).orgs || []).length === 1, 'the update minted a second org row on disk');
    });

    await check('P7 a normal partial update still lands (CONTROL)', async () => {
        reset();
        const org = teams.createOrg('P7 Org');
        const out = await teams.updateOrg(org.id, { name: 'P7 Renamed', desc: 'kept' });
        assert(out && out.name === 'P7 Renamed', 'the rename did not land: ' + JSON.stringify(out && out.name));
        const row = ((disk() || {}).orgs || []).find(o => o.id === org.id);
        assert(row && row.name === 'P7 Renamed' && row.desc === 'kept', 'the rename did not persist');
    });

    await check('P8 updateOrg refuses a blank name and stores nothing', async () => {
        reset();
        const org = teams.createOrg('P8 Org');
        const out = await teams.updateOrg(org.id, { name: '   ' });
        assert(out && out.error, 'a blank name was accepted as a success: ' + JSON.stringify(out));
        assert(out.code === 'E_INVALID_NAME', 'the refusal is not named E_INVALID_NAME: ' + JSON.stringify(out.code));
        assert(teams.getOrg(org.id).name === 'P8 Org', 'the blank name reached the record');
        const row = ((disk() || {}).orgs || []).find(o => o.id === org.id);
        assert(row && row.name === 'P8 Org', 'the blank name reached the store');
    });

    await check('P9 dept creates do not exhaust the org creation budget', async () => {
        reset();
        const org = teams.createOrg('P9 Org');
        assert(org && org.id, 'setup: the first org was not created: ' + JSON.stringify(org));
        for (let i = 0; i < 12; i++) {
            const d = teams.createDept('P9 Dept ' + i, { org: org.id });
            assert(d && d.id, 'setup: dept ' + i + ' was not created: ' + JSON.stringify(d));
        }
        const second = teams.createOrg('P9 Second Org');
        assert(second && second.id,
            'a dept create spent the ORG budget: ' + JSON.stringify(second));
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
