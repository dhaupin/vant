#!/usr/bin/env node
/**
 * Audit round 61 pins - the orgchart cascade must report what it actually did,
 * and every orgchart write must honour a configured RLS policy.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round61-teams-cascade.test.js
 *
 * THE DEFECTS (round 60's teams lane reported both as out of scope):
 *
 *  1. `deleteDept` / `deleteOrg` awaited their child deletes and DISCARDED the
 *     results, then deleted themselves and answered
 *     `{deleted:true, cascaded:{teams|depts}}`. A child whose fail-closed save
 *     was refused is still on disk, so the parent reported a cascade that
 *     never landed - and the parent row was gone, so a retry cannot reach the
 *     orphan through it.
 *  2. `createRole` and `assign` never called `_checkRLS`, while createOrg /
 *     createDept / createTeam do. A configured per-context policy that denied
 *     `team:role` / `team:assign` was never asked.
 *  3. (same file, same class) `deleteDept` / `deleteOrg` snapshotted the model
 *     AFTER their own assignment cleanup, so a refused parent save restored
 *     the parent row only and the assignments stayed deleted in memory.
 *
 * Pins:
 *   C1  a refused child save makes deleteDept answer E_CASCADE_REFUSED, not a
 *       success, and the dept is left in place (RED pre-fix)
 *   C2  the same through deleteOrg over a dept (RED pre-fix)
 *   C3  a refused parent save rolls its own assignments back with the row
 *       (RED pre-fix)
 *   C4  a healthy cascade still deletes and reports the children (CONTROL)
 *   C5  deleteTeam under a refused save keeps the team + roles + assignments
 *       (CONTROL for round 60's snapshot order)
 *   C6  an RLS denial on `team:role` blocks createRole (RED pre-fix)
 *   C7  an RLS denial on `team:assign` blocks assign (RED pre-fix)
 *   C8  the same fake policy leaves createOrg alone (CONTROL, no over-reach)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'qc-r61-teams';
const BRAIN_DIR = path.join(ROOT, 'models', 'private', BRAIN);
const BLOCKER = path.join(require('os').tmpdir(), 'qc-r61-teams-blocker');
// A regular FILE where the store's directory should be: FileStorage cannot
// mkdir under it, so the write throws at once (no 8s lock wait). A previous
// run may have left that path as a DIRECTORY (the pre-seam tree), so remove it
// first - otherwise writeFileSync fails, no blocker exists, and every "refused"
// save silently succeeds (the pin would then be green for the wrong reason).
try { fs.rmSync(BLOCKER, { recursive: true, force: true }); } catch (e) { /* absent */ }
fs.writeFileSync(BLOCKER, 'qc blocker');

process.env.VANT_BRAIN = BRAIN;

function wipe() {
    try { fs.rmSync(BRAIN_DIR, { recursive: true, force: true }); } catch (e) { /* absent */ }
}
wipe();

const sandboxMod = require(path.join(ROOT, 'lib', 'sandbox'));
const sandbox = sandboxMod.defaultSandbox;
const wasConfigured = sandbox._explicitlyConfigured;
const wasRls = sandbox.rls;
sandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true, canExecute: true });
sandbox._explicitlyConfigured = true;

const teams = require(path.join(ROOT, 'lib', 'teams'));
const config = require(path.join(ROOT, 'lib', 'config'));

let passed = 0, failed = 0;
const failures = [];
// Org quota is a hard 10 per process, so every pin's orgs are removed after it.
const createdOrgs = [];

// The create* rate limiter is a real 60s window per kind; each pin builds its
// own tree, so give each pin a fresh minute (the round-60 teams suite's seam).
let CLOCK = Date.now();
Date.now = () => CLOCK;

// (round 82) The escrow spend-rate window asks `lib/clock-guard.js` now, and
// this suite moves the wall clock on purpose. Re-baseline the guard after each
// step, or its own harness reads as an untrusted clock.
const escrowMod = require(path.join(ROOT, 'lib', 'escrow'));

async function check(name, fn) {
    CLOCK += 120000;
    escrowMod._resetEscrowClockGuard();
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    } finally {
        disarm();
        for (const id of createdOrgs.splice(0)) {
            try { if (teams.getOrg(id)) await teams.deleteOrg(id); } catch (e) { /* cleanup is best-effort */ }
        }
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ---- the refused-save seam -------------------------------------------------
// `_getStorePath()` asks config for `teams.store`; pointing that override under
// a regular FILE makes FileStorage.write throw at once, so `_saveTeams()`
// answers {ok:false} without the 8s lock wait. `budget` spends the failure on
// exactly ONE save, so the parent's own save can still land - the exact shape
// that used to produce the lying success.
const origGet = config.get;
let savedBudget = 0;
let savedCalls = 0;
config.get = function (key, defaultValue, options) {
    if (key === 'teams.store') {
        savedCalls++;
        if (savedBudget > 0) {
            savedBudget--;
            return path.join(BLOCKER, 'orgchart', 'teams.json');
        }
    }
    return origGet.call(config, key, defaultValue, options);
};

function armOneSaveRefusal() {
    savedBudget = 0;
    savedCalls = 0;
    // Calibrate: count the get('teams.store') calls one real save makes.
    const probeOrg = teams.createOrg('calibrate-' + Date.now());
    assert(probeOrg && probeOrg.id, 'calibration: a healthy save must succeed');
    const perSave = savedCalls;
    savedCalls = 0;
    savedBudget = perSave;
    return perSave;
}

function disarm() { savedBudget = 0; }

function uniq(prefix) { return prefix + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e4); }

function buildTree(label) {
    const org = teams.createOrg(uniq('org-' + label));
    assert(org && org.id, 'setup: org create failed: ' + JSON.stringify(org));
    createdOrgs.push(org.id);
    const dept = teams.createDept(uniq('dept-' + label), { org: org.id });
    assert(dept && dept.id, 'setup: dept create failed: ' + JSON.stringify(dept));
    const team = teams.createTeam(uniq('team-' + label), { dept: dept.id });
    assert(team && team.id, 'setup: team create failed: ' + JSON.stringify(team));
    const role = teams.createRole(uniq('role-' + label), { team: team.id });
    assert(role && role.id, 'setup: role create failed: ' + JSON.stringify(role));
    return { org, dept, team, role };
}

(async () => {
    await check('C1 a refused child save makes deleteDept refuse, not report a cascade', async () => {
        const t = buildTree('c1');
        const agent = uniq('agent');
        teams.assign(agent, { team: t.team.id });
        const perSave = armOneSaveRefusal();
        assert(perSave > 0, 'calibration found no store lookup: the seam is not wired');
        assert(fs.statSync(BLOCKER).isFile(), 'setup: the store blocker must be a regular file');
        let out;
        try { out = await teams.deleteDept(t.dept.id); } finally { disarm(); }
        assert(out && out.deleted !== true,
            'deleteDept answered success while its child save was refused: ' + JSON.stringify(out));
        assert(out.code === 'E_CASCADE_REFUSED',
            'the refusal is not named E_CASCADE_REFUSED: ' + JSON.stringify(out));
        assert(out.refused && out.refused.teams && out.refused.teams.some(r => r.id === t.team.id),
            'the refused team is not named: ' + JSON.stringify(out.refused));
        assert(teams.getDept(t.dept.id), 'the dept was deleted anyway - a retry cannot reach the orphan');
        assert(teams.getTeam(t.team.id), 'setup: the child team should still exist after its refused save');
    });

    await check('C2 the same lie through deleteOrg over a dept', async () => {
        const t = buildTree('c2');
        const perSave = armOneSaveRefusal();
        let out;
        try { out = await teams.deleteOrg(t.org.id); } finally { disarm(); }
        assert(perSave > 0, 'calibration found no store lookup');
        assert(out && out.deleted !== true,
            'deleteOrg answered success while a dept cascade refused: ' + JSON.stringify(out));
        assert(out.code === 'E_CASCADE_REFUSED', 'the refusal is not named: ' + JSON.stringify(out));
        assert(out.refused && out.refused.depts && out.refused.depts.some(r => r.id === t.dept.id),
            'the refused dept is not named: ' + JSON.stringify(out.refused));
        assert(teams.getOrg(t.org.id), 'the org was deleted anyway');
    });

    await check('C3 a refused parent save rolls its own assignments back with the row', async () => {
        const org = teams.createOrg(uniq('org-c3'));
        createdOrgs.push(org.id);
        const dept = teams.createDept(uniq('dept-c3'), { org: org.id });
        const agent = uniq('agent-c3');
        const a = teams.assign(agent, { dept: dept.id });
        assert(a && !a.error, 'setup: assign failed: ' + JSON.stringify(a));
        armOneSaveRefusal();
        let out;
        try { out = await teams.deleteDept(dept.id); } finally { disarm(); }
        assert(out && out.code === 'E_SAVE_REFUSED', 'setup: the parent save should have been refused: ' + JSON.stringify(out));
        assert(teams.getDept(dept.id), 'the dept row was not restored');
        assert(teams.getAssignment(agent),
            'the assignment was deleted and NOT restored - it is gone in memory while the caller was told nothing persisted');
    });

    await check('C4 a healthy cascade still deletes and reports its children (CONTROL)', async () => {
        const t = buildTree('c4');
        const out = await teams.deleteDept(t.dept.id);
        assert(out && out.deleted === true, 'a healthy cascade did not answer success: ' + JSON.stringify(out));
        assert(Array.isArray(out.cascaded && out.cascaded.teams) && out.cascaded.teams.includes(t.team.id),
            'the cascade did not report the deleted team: ' + JSON.stringify(out.cascaded));
        assert(!teams.getDept(t.dept.id) && !teams.getTeam(t.team.id), 'rows survived a healthy cascade');
    });

    await check('C5 deleteTeam under a refused save keeps team + roles + assignments (CONTROL)', async () => {
        const t = buildTree('c5');
        const agent = uniq('agent-c5');
        teams.assign(agent, { team: t.team.id });
        armOneSaveRefusal();
        let out;
        try { out = await teams.deleteTeam(t.team.id); } finally { disarm(); }
        assert(out && out.code === 'E_SAVE_REFUSED', 'setup: the save should have been refused: ' + JSON.stringify(out));
        assert(teams.getTeam(t.team.id), 'the team row was not restored');
        assert(teams.getRole(t.role.id), 'the role was not restored with the team (round 60 snapshot order)');
        assert(teams.getAssignment(agent), 'the assignment was not restored with the team');
    });

    // ---- RLS parity --------------------------------------------------------
    // `_checkRLS` asks `sandbox.rls.assertSync`; the module-level `rls` accessor
    // resolves `defaultSandbox.rls`, so the fake goes on the INSTANCE.
    const origRls = sandbox.rls;
    function denyResources(resources) {
        sandbox.rls = {
            assertSync: (userCtx, resource) => {
                if (resources.includes(resource)) {
                    const e = new Error('denied ' + resource);
                    e.code = 'RLS_DENIED';
                    throw e;
                }
                return true;
            }
        };
    }
    function restoreRls() { sandbox.rls = origRls; }

    await check('C6 an RLS denial on team:role blocks createRole', async () => {
        const t = buildTree('c6');
        denyResources(['team:role']);
        let out;
        try {
            out = teams.createRole(uniq('role-denied'), { team: t.team.id, userCtx: { userId: 'u1' } });
        } finally { restoreRls(); }
        assert(out && out.code === 'E_RLS',
            'createRole ignored the configured RLS policy: ' + JSON.stringify(out));
        assert(!teams.listRoles(t.team.id).some(r => String(r.name).startsWith('role-denied')),
            'the denied role was created anyway');
    });

    await check('C7 an RLS denial on team:assign blocks assign', async () => {
        const t = buildTree('c7');
        const agent = uniq('agent-denied');
        denyResources(['team:assign']);
        let out;
        try {
            out = teams.assign(agent, { team: t.team.id, userCtx: { userId: 'u1' } });
        } finally { restoreRls(); }
        assert(out && out.code === 'E_RLS',
            'assign ignored the configured RLS policy: ' + JSON.stringify(out));
        assert(!teams.getAssignment(agent), 'the denied assignment was recorded anyway');
    });

    await check('C8 the same fake policy leaves createOrg alone (CONTROL)', async () => {
        denyResources(['team:role']);
        let out;
        try {
            out = teams.createOrg(uniq('org-c8'), { userCtx: { userId: 'u1' } });
        } finally { restoreRls(); }
        if (out && out.id) createdOrgs.push(out.id);
        assert(out && out.id && !out.error, 'an unrelated RLS resource blocked createOrg: ' + JSON.stringify(out));
    });

    sandbox.rls = wasRls;
    sandbox._explicitlyConfigured = wasConfigured;
    config.get = origGet;
    try { fs.unlinkSync(BLOCKER); } catch (e) { /* gone */ }
    wipe();

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
