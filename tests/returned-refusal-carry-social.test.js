#!/usr/bin/env node
/**
 * (round 120) RETURNED REFUSALS IN THE SOCIAL / ORG / BRAIN LAYER KEEP A CODE.
 *
 * Triage of the code-less `return { error: ... }` sites found real refusals
 * that dropped their class. This suite pins the fixed paths in:
 *   - lib/consensus.js: missing vote (E_NOT_FOUND 404), closed/expired/locked
 *     vote and double vote (CONFLICT 409), missing deposit (VALIDATION_FAILED
 *     400), verify() on a topic with no hash (CONFLICT 409), and a CONTROL
 *     that a normal vote resolves.
 *   - lib/teams.js: missing org/dept/team on update/delete and the no-parent
 *     paths of createDept/createTeam/createRole (E_NOT_FOUND 404), plus a
 *     CONTROL that org -> dept -> team still creates and reads back.
 *   - lib/forum.js: "Not in space" on intersect/pivot/spin/message/leave
 *     (CONFLICT 409), invalid axis (VALIDATION_FAILED 400), missing
 *     intersection (NOT_FOUND 404), saveToBrain carries the write refusal code
 *     (STORAGE_WRITE_DENIED 403) and falls to E_SAVE_REFUSED (409) when the
 *     error has no code; enter() is the control.
 *   - lib/islands.js: duplicate create (E_DUPLICATE 409), missing island on
 *     updateTriggers/deleteIsland/enableIsland/disableIsland
 *     (E_ISLAND_NOT_FOUND 404), non-array/import input
 *     (VAF_INPUT_INVALID 400), plus a control create/update/delete.
 *   - lib/brain.js: tmp-space bad segment (VAF_PATH_BLOCKED 400), missing
 *     tmp-space file (NOT_FOUND 404), brainSaveNeurons(null)
 *     (VALIDATION_FAILED 400), plus drop/get/delete controls.
 *
 * Every pin also checks the status table and statusForResult(), so the code
 * AND the class agree. Degraded or best-effort returns (peerVerify with no
 * peers, transform gatherers, scan helpers) were triaged and left untouched.
 *
 * Run: node tests/returned-refusal-carry-social.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r120-social-' + Date.now().toString(36));

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const teams = require(path.join(ROOT, 'lib', 'teams'));
const forum = require(path.join(ROOT, 'lib', 'forum'));
const islands = require(path.join(ROOT, 'lib', 'islands'));
const brain = require(path.join(ROOT, 'lib', 'brain'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

function assertRefusal(res, code, status, label) {
    assert.ok(res && typeof res === 'object', label + ': no result object');
    assert.strictEqual(res.code, code,
        label + ': expected code ' + code + ', got ' + JSON.stringify(res.code) + ' (error=' + JSON.stringify(res.error) + ')');
    assert.strictEqual(errors.httpStatusFor({ code: res.code }), status,
        label + ': table status for ' + res.code + ' is ' + errors.httpStatusFor({ code: res.code }) + ', expected ' + status);
    const cls = statusForResult(res);
    assert.strictEqual(cls.refusal, true, label + ': statusForResult did not read a refusal');
    assert.strictEqual(cls.code, code, label + ': statusForResult code drift');
    assert.strictEqual(cls.status, status, label + ': statusForResult status ' + cls.status + ', expected ' + status);
}

(async () => {
    const S = Date.now().toString(36) + '-';

    // ---------------------------------------------------------------- consensus
    await test('C1: consensus vote/tally/verify/checksum on a missing topic -> E_NOT_FOUND 404', async () => {
        const miss = 'r120-missing-' + S;
        assertRefusal(await consensus.vote(miss, 'yes', 'agent-1', { requireRegistry: false }), 'E_NOT_FOUND', 404, 'vote');
        assertRefusal(await consensus.tally(miss), 'E_NOT_FOUND', 404, 'tally');
        assertRefusal(await consensus.checksum(miss), 'E_NOT_FOUND', 404, 'checksum');
        const v = await consensus.verify(miss);
        assert.strictEqual(v.valid, false, 'verify on missing topic must be invalid');
        assertRefusal(v, 'E_NOT_FOUND', 404, 'verify');
    });

    await test('C2: consensus verify on a fresh topic with no tally hash -> CONFLICT 409', async () => {
        const T = 'r120-nohash-' + S;
        const made = await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: Date.now() + 60000 });
        assert.ok(made && !made.error, 'topic create failed: ' + JSON.stringify(made));
        const v = await consensus.verify(T);
        assert.strictEqual(v.valid, false, 'verify without a stored hash must be invalid');
        assertRefusal(v, 'CONFLICT', 409, 'verify no hash');
    });

    await test('C3: consensus double vote -> CONFLICT 409; CONTROL: the first vote is accepted', async () => {
        const T = 'r120-double-' + S;
        assert.ok(!(await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: Date.now() + 60000 })).error, 'create failed');
        const first = await consensus.vote(T, 'yes', 'r120-voter-1', { requireRegistry: false });
        assert.ok(first && !first.error, 'CONTROL first vote was refused: ' + JSON.stringify(first).slice(0, 160));
        const second = await consensus.vote(T, 'yes', 'r120-voter-1', { requireRegistry: false });
        assert.ok(second && /Already voted/.test(second.error || ''), 'error text drift: ' + JSON.stringify(second));
        assertRefusal(second, 'CONFLICT', 409, 'double vote');
    });

    await test('C4: consensus vote on a resolved topic -> CONFLICT 409 ("Vote closed")', async () => {
        const T = 'r120-closed-' + S;
        assert.ok(!(await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: Date.now() + 60000 })).error, 'create failed');
        assert.ok(!(await consensus.vote(T, 'yes', 'r120-voter-2', { requireRegistry: false })).error, 'setup vote failed');
        const res = await consensus.resolve(T, 'yes', { agentId: 'r120-admin' });
        assert.ok(res && res.resolved === true, 'resolve failed: ' + JSON.stringify(res).slice(0, 160));
        const late = await consensus.vote(T, 'no', 'r120-voter-3', { requireRegistry: false });
        assert.ok(late && /Vote closed/.test(late.error || ''), 'error text drift: ' + JSON.stringify(late));
        assertRefusal(late, 'CONFLICT', 409, 'vote closed');
    });

    await test('C5: consensus past-deadline vote -> CONFLICT 409 (locked at creation / expired)', async () => {
        const L = 'r120-locked-' + S;
        assert.ok(!(await consensus.create(L, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: Date.now() - 1000 })).error, 'create failed');
        const locked = await consensus.vote(L, 'yes', 'r120-voter-4', { requireRegistry: false });
        assert.ok(locked && /Deadline locked at creation/.test(locked.error || ''), 'error text drift: ' + JSON.stringify(locked));
        assertRefusal(locked, 'CONFLICT', 409, 'deadline locked');
        const E = 'r120-expired-' + S;
        assert.ok(!(await consensus.create(E, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deadline: Date.now() - 1000, lockDeadline: false })).error, 'create failed');
        const expired = await consensus.vote(E, 'yes', 'r120-voter-5', { requireRegistry: false });
        assert.ok(expired && /Vote expired/.test(expired.error || ''), 'error text drift: ' + JSON.stringify(expired));
        assertRefusal(expired, 'CONFLICT', 409, 'vote expired');
    });

    await test('C6: consensus deposit required -> VALIDATION_FAILED 400', async () => {
        const T = 'r120-deposit-' + S;
        assert.ok(!(await consensus.create(T, { ballot: ['yes', 'no'], minQuorum: 5, requireRegistry: false, useTrustWeight: false, deposit: 10, deadline: Date.now() + 60000 })).error, 'create failed');
        const r = await consensus.vote(T, 'yes', 'r120-voter-6', { requireRegistry: false });
        assert.ok(r && /Deposit required/.test(r.error || ''), 'error text drift: ' + JSON.stringify(r));
        assertRefusal(r, 'VALIDATION_FAILED', 400, 'deposit required');
    });

    // ------------------------------------------------------------------- teams
    await test('T1: teams createDept/createTeam/createRole with no parent -> E_NOT_FOUND 404', async () => {
        if (teams.listOrgs().length === 0) {
            const d = teams.createDept('R120 NoOrg Dept', {});
            assert.ok(d && /No organization found/.test(d.error || ''), 'dept error drift: ' + JSON.stringify(d));
            assertRefusal(d, 'E_NOT_FOUND', 404, 'no organization');
        }
        if (teams.listDepts().length === 0) {
            const t = teams.createTeam('R120 NoDept Team', {});
            assert.ok(t && /No department found/.test(t.error || ''), 'team error drift: ' + JSON.stringify(t));
            assertRefusal(t, 'E_NOT_FOUND', 404, 'no department');
        }
        if (teams.listTeams().length === 0) {
            const r = teams.createRole('R120 NoTeam Role', {});
            assert.ok(r && /No team found/.test(r.error || ''), 'role error drift: ' + JSON.stringify(r));
            assertRefusal(r, 'E_NOT_FOUND', 404, 'no team');
        }
    });

    await test('T2: teams updateOrg/deleteOrg/deleteDept/deleteTeam on a missing id -> E_NOT_FOUND 404', async () => {
        const miss = 'r120-missing-' + S;
        assertRefusal(await teams.updateOrg(miss, { name: 'X' }), 'E_NOT_FOUND', 404, 'updateOrg');
        assertRefusal(await teams.deleteOrg(miss), 'E_NOT_FOUND', 404, 'deleteOrg');
        assertRefusal(await teams.deleteDept(miss), 'E_NOT_FOUND', 404, 'deleteDept');
        assertRefusal(await teams.deleteTeam(miss), 'E_NOT_FOUND', 404, 'deleteTeam');
    });

    await test('T3: CONTROL: org -> dept -> team still creates and reads back', async () => {
        const org = teams.createOrg('R120 Control Org');
        assert.ok(org && !org.error, 'org create failed: ' + JSON.stringify(org));
        assert.ok(teams.getOrg(org.id), 'org not readable');
        const dept = teams.createDept('R120 Control Dept', { org: org.id });
        assert.ok(dept && !dept.error, 'dept create failed: ' + JSON.stringify(dept));
        const team = teams.createTeam('R120 Control Team', { dept: dept.id });
        assert.ok(team && !team.error, 'team create failed: ' + JSON.stringify(team));
    });

    // ------------------------------------------------------------------- forum
    await test('F1: forum actions outside the space -> CONFLICT 409; CONTROL: enter() succeeds', async () => {
        const out = [
            ['intersect', forum.intersect('other')],
            ['pivot', forum.pivot('y')],
            ['spin', forum.spin(30)],
            ['message', forum.message('other', 'hi')],
            ['leave', forum.leave()]
        ];
        for (const [label, r] of out) {
            assert.ok(r && /Not in space/.test(r.error || ''), label + ' error drift: ' + JSON.stringify(r));
            assertRefusal(r, 'CONFLICT', 409, label);
        }
        const entered = forum.enter();
        assert.ok(entered && entered.entered === true, 'CONTROL enter failed: ' + JSON.stringify(entered));
    });

    await test('F2: forum invalid axis -> VALIDATION_FAILED 400; missing intersection -> NOT_FOUND 404', async () => {
        const axis = forum.pivot('not-an-axis');
        assert.ok(axis && /Invalid axis/.test(axis.error || ''), 'axis error drift: ' + JSON.stringify(axis));
        assertRefusal(axis, 'VALIDATION_FAILED', 400, 'invalid axis');
        const msg = forum.message('ghost-' + S, 'hi');
        assert.ok(msg && /No intersection with/.test(msg.error || ''), 'intersection error drift: ' + JSON.stringify(msg));
        assertRefusal(msg, 'NOT_FOUND', 404, 'missing intersection');
    });

    await test('F3: forum saveToBrain carries the write refusal code; plain error falls to E_SAVE_REFUSED', async () => {
        const origWrite = brain.write;
        try {
            brain.write = async () => { throw new errors.VantError('stub write refused', { code: 'STORAGE_WRITE_DENIED' }); };
            const typed = await forum.saveToBrain();
            assert.strictEqual(typed.saved, false, 'typed stub did not refuse');
            assert.ok(/stub write refused/.test(typed.error || ''), 'error text drift: ' + JSON.stringify(typed));
            assertRefusal(typed, 'STORAGE_WRITE_DENIED', 403, 'saveToBrain typed');

            brain.write = async () => { throw new Error('plain write failed'); };
            const plain = await forum.saveToBrain();
            assert.strictEqual(plain.saved, false, 'plain stub did not refuse');
            assert.ok(/plain write failed/.test(plain.error || ''), 'error text drift: ' + JSON.stringify(plain));
            assertRefusal(plain, 'E_SAVE_REFUSED', 409, 'saveToBrain plain');
        } finally {
            brain.write = origWrite;
        }
    });

    // ----------------------------------------------------------------- islands
    await test('I1: islands duplicate create -> E_DUPLICATE 409; missing island ops -> E_ISLAND_NOT_FOUND 404', async () => {
        const name = 'r120isl' + S.replace(/-/g, '');
        const made = islands.createIsland(name, { type: 'static' });
        assert.ok(made && !made.error, 'CONTROL create failed: ' + JSON.stringify(made));
        const dup = islands.createIsland(name, { type: 'static' });
        assert.ok(dup && /Island (already exists|name is already in use)/.test(dup.error || ''), 'duplicate error drift: ' + JSON.stringify(dup));
        assertRefusal(dup, 'E_DUPLICATE', 409, 'duplicate island');

        const miss = 'r120missing' + S.replace(/-/g, '');
        const checks = [
            ['updateTriggers', islands.updateTriggers(miss, [])],
            ['deleteIsland', islands.deleteIsland(miss)],
            ['enableIsland', islands.enableIsland(miss)],
            ['disableIsland', islands.disableIsland(miss)]
        ];
        for (const [label, r] of checks) {
            assert.ok(r && r.error === 'Island not found: ' + miss, label + ' error drift: ' + JSON.stringify(r));
            assertRefusal(r, 'E_ISLAND_NOT_FOUND', 404, label);
        }
        const upd = islands.updateTriggers(name, ['x']);
        assert.ok(upd && !upd.error, 'CONTROL updateTriggers failed: ' + JSON.stringify(upd));
        const del = islands.deleteIsland(name);
        assert.ok(del && del.deleted === true, 'CONTROL deleteIsland failed: ' + JSON.stringify(del));
    });

    await test('I2: islands bad input (triggers/bulk/import) -> VAF_INPUT_INVALID 400', async () => {
        const name = 'r120in' + S.replace(/-/g, '');
        islands.createIsland(name, { type: 'static' });
        try {
            const trg = islands.updateTriggers(name, 'not-an-array');
            assert.ok(trg && /triggers must be an array/.test(trg.error || ''), 'triggers error drift: ' + JSON.stringify(trg));
            assertRefusal(trg, 'VAF_INPUT_INVALID', 400, 'triggers array');

            const bc = islands.bulkCreate('nope');
            assert.ok(bc && /bulkCreate expects an array/.test(bc.error || ''), 'bulkCreate error drift: ' + JSON.stringify(bc));
            assertRefusal(bc, 'VAF_INPUT_INVALID', 400, 'bulkCreate array');

            const bd = islands.bulkDelete('nope');
            assert.ok(bd && /bulkDelete expects an array/.test(bd.error || ''), 'bulkDelete error drift: ' + JSON.stringify(bd));
            assertRefusal(bd, 'VAF_INPUT_INVALID', 400, 'bulkDelete array');

            const imp = islands.importOne({});
            assert.ok(imp && /name required/.test(imp.error || ''), 'import error drift: ' + JSON.stringify(imp));
            assertRefusal(imp, 'VAF_INPUT_INVALID', 400, 'import name');
        } finally {
            islands.deleteIsland(name);
        }
    });

    // ------------------------------------------------------------------- brain
    await test('B1: brain tmp-space bad segment -> VAF_PATH_BLOCKED 400', async () => {
        const a = brain.myDropFile('../evil.txt', 'x');
        assert.ok(a && /Invalid file name/.test(a.error || ''), 'myDropFile error drift: ' + JSON.stringify(a));
        assertRefusal(a, 'VAF_PATH_BLOCKED', 400, 'myDropFile');
        const b = brain.dropFile('sub/evil.txt', 'x');
        assert.ok(b && /Invalid file name/.test(b.error || ''), 'dropFile error drift: ' + JSON.stringify(b));
        assertRefusal(b, 'VAF_PATH_BLOCKED', 400, 'dropFile');
        const c = brain.myDeleteFile('../evil.txt');
        assertRefusal(c, 'VAF_PATH_BLOCKED', 400, 'myDeleteFile');
        const d = brain.deleteFile('sub/evil.txt');
        assertRefusal(d, 'VAF_PATH_BLOCKED', 400, 'deleteFile');
    });

    await test('B2: brain tmp-space missing file -> NOT_FOUND 404; CONTROL: drop/get/delete work', async () => {
        const miss = 'r120-missing-' + S + '.txt';
        const g1 = brain.myGetFile(miss);
        assert.ok(g1 && g1.error === 'not found', 'myGetFile error drift: ' + JSON.stringify(g1));
        assertRefusal(g1, 'NOT_FOUND', 404, 'myGetFile missing');
        const g2 = brain.getFile(miss);
        assert.ok(g2 && g2.error === 'not found', 'getFile error drift: ' + JSON.stringify(g2));
        assertRefusal(g2, 'NOT_FOUND', 404, 'getFile missing');

        const fname = 'r120-ok-' + S + '.txt';
        const dropped = brain.dropFile(fname, 'hello');
        assert.ok(dropped && dropped.saved === fname, 'CONTROL dropFile failed: ' + JSON.stringify(dropped));
        const read = brain.getFile(fname);
        assert.strictEqual(read && read.content, 'hello', 'CONTROL getFile did not read back');
        brain.deleteFile(fname);

        const myName = 'r120-my-' + S + '.txt';
        const myDrop = brain.myDropFile(myName, 'world');
        assert.ok(myDrop && myDrop.saved === myName, 'CONTROL myDropFile failed: ' + JSON.stringify(myDrop));
        const myRead = brain.myGetFile(myName);
        assert.strictEqual(myRead && myRead.content, 'world', 'CONTROL myGetFile did not read back');
        brain.myDeleteFile(myName);
    });

    await test('B3: brain brainSaveNeurons(null) -> VALIDATION_FAILED 400', async () => {
        const r = brain.brainSaveNeurons(null);
        assert.ok(r && /data required/.test(r.error || ''), 'error drift: ' + JSON.stringify(r));
        assertRefusal(r, 'VALIDATION_FAILED', 400, 'brainSaveNeurons');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})();
