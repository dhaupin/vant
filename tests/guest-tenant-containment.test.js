'use strict';

/**
 * (T1275-VANT-GUEST) THE GUEST/TENANT PATH: one header per credential, one
 * container per guest, containment both ways, and a trace for every refusal.
 *
 * Measured on the 0.8.6 artifact (`axolotl` @ 97757dc) with a real keyed pod,
 * a real org/dept/team, and real guest tokens:
 *
 *   - a valid `vguest_` token in `x-api-key` satisfied the door's key boundary
 *     and carried NO identity into the execution, so the call ran as the
 *     OPERATOR (`guest_list` answered n=3). One wrong header, full access.
 *   - a `human` guest calling `brain_write` answered
 *     `{"saved":true,"path":"models/private/vant/guest-note.md"}` - the
 *     operator's own brain root.
 *   - a guest scoped `team:platform` was refused the channel owned by
 *     `org:acme` - the org it belongs to - with `E_TENANT_CHANNEL`, while an
 *     `org:acme` guest saw every team inside it: containment ran one way.
 *   - that refusal produced NO operator line and NO audit row anywhere.
 *
 * Pins: G1/G1b (wrong header), G2 (control: the right header still works),
 * G3/G3b (guest write scope + its control), G4/G4b (up-containment + its
 * control), G5 (the trace: line AND audit row), G6 (control: the operator
 * lane is untouched).
 *
 * Discrimination: G1, G3, G4 and G5 fail against the pre-fix tree (G1's
 * resolver did not exist, G3's policy did not exist, G4's ancestor rules did
 * not exist, G5 had no trace to find); G2/G3b/G4b/G6 are the negative
 * controls and hold on both trees.
 */

const { scratchBrain } = require('./scratch-brain');

scratchBrain('t1275-guest-' + process.pid);

let passed = 0, failed = 0;
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = e && e.message ? String(e.message).split('\n')[0] : String(e);
        failures.push(name + ': ' + msg);
        console.log('  \u2717 ' + name + ' :: ' + msg);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
    console.log('=== T1275-VANT-GUEST guest/tenant path pins ===\n');

    const doorAuth = require('../lib/door-auth');
    const guests = require('../lib/guests');

    // ------------------------------------------------------------------ G1 ---
    await pin('G1 a credential is accepted only in its own header (guest token in x-api-key)', async () => {
        const token = 'vguest_abc123def456_' + 'a'.repeat(64);
        const wrong = doorAuth.resolveCredential({ 'x-api-key': token });
        assert(wrong.ok === false, 'a guest token in x-api-key resolved as a credential: ' + JSON.stringify(wrong));
        assert(wrong.code === 'E_WRONG_CREDENTIAL_HEADER',
            'the refusal must name the header rule, got ' + String(wrong.code));
        assert(/x-api-key/.test(String(wrong.message)), 'the refusal must name the header: ' + String(wrong.message));
        // And it is never the shared key: a boundary that asks for the key gets
        // nothing, so it cannot be satisfied by a credential whose identity the
        // door does not bind.
        assert(doorAuth.presentedKey({ 'x-api-key': token }) === undefined,
            'presentedKey answered a guest token as the shared key');
    });

    await pin('G1b a credential in a header that does not carry its kind is refused (shared key in x-habitat-token)', async () => {
        const wrong = doorAuth.resolveCredential({ 'x-habitat-token': 'operator-shared-key' });
        assert(wrong.ok === false && wrong.code === 'E_WRONG_CREDENTIAL_HEADER',
            'a shared key in x-habitat-token must be refused, got ' + JSON.stringify(wrong));
        const conflict = doorAuth.resolveCredential({
            authorization: 'Bearer vguest_a_' + 'b'.repeat(64),
            'x-habitat-token': 'vopcap_c_' + 'd'.repeat(64)
        });
        assert(conflict.ok === false && conflict.code === 'E_CONFLICTING_CREDENTIALS',
            'two different identity tokens must be refused, got ' + JSON.stringify(conflict));
    });

    // ------------------------------------------------------------------ G2 ---
    await pin('G2 CONTROL: the guest identity lane still resolves (Bearer and x-habitat-token)', async () => {
        const token = 'vguest_e_' + 'f'.repeat(64);
        const bearer = doorAuth.resolveCredential({ authorization: 'Bearer ' + token });
        assert(bearer.ok && bearer.kind === 'guest' && bearer.token === token,
            'a guest token in Authorization must resolve as a guest: ' + JSON.stringify(bearer));
        const habitat = doorAuth.resolveCredential({ 'x-habitat-token': token });
        assert(habitat.ok && habitat.kind === 'guest',
            'a guest token in x-habitat-token keeps its T1100 compatibility: ' + JSON.stringify(habitat));
        const shared = doorAuth.resolveCredential({ 'x-api-key': 'the-shared-key' });
        assert(shared.ok && shared.kind === 'shared' && doorAuth.presentedKey({ 'x-api-key': 'the-shared-key' }) === 'the-shared-key',
            'the shared key must still resolve from x-api-key: ' + JSON.stringify(shared));
        // An identity token WINS over a shared key rather than being dropped.
        const both = doorAuth.resolveCredential({ 'x-api-key': 'the-shared-key', authorization: 'Bearer ' + token });
        assert(both.ok && both.kind === 'guest',
            'the identity must win when both are presented: ' + JSON.stringify(both));
    });

    // ------------------------------------------------------------------ G3 ---
    await pin('G3 a guest write lands only in the guest container (the operator brain root is refused)', async () => {
        const guest = { id: 'g1', role: 'human', scopeOwner: 'team:t1' };
        const out = guests.guestScopeVerdict('brain_write', { name: 'guest-note.md', content: 'x' }, guest);
        assert(out.allowed === false, 'brain_write at the brain root must be refused: ' + JSON.stringify(out));
        assert(out.code === 'E_GUEST_SCOPE', 'the refusal must be typed, got ' + String(out.code));
        assert(String(out.reason).includes('guest-g1-'), 'the refusal must name the allowed prefix: ' + String(out.reason));
        const traversal = guests.guestScopeVerdict('brain_write', { name: 'guest-g1-../../operator.md' }, guest);
        assert(traversal.allowed === false, 'a traversal out of the container must be refused: ' + JSON.stringify(traversal));
        const state = guests.guestScopeVerdict('vant_memory_state', { key: 'state/x.json', value: 1 }, guest);
        assert(state.allowed === false, 'a guest memory-state write outside its container must be refused: ' + JSON.stringify(state));
    });

    await pin('G3b CONTROL: the guest container itself is writable, and reads are untouched', async () => {
        const guest = { id: 'g1', role: 'human', scopeOwner: 'team:t1' };
        const own = guests.guestScopeVerdict('brain_write', { name: 'guest-g1-notes.md', content: 'x' }, guest);
        assert(guests.guestScopeVerdict('vant_storage_write', { path: 'guests/g1/notes.md' }, guest).allowed === true,
            'the path-shaped spelling is the storage container too');
        assert(own.allowed === true, 'a write inside the guest container must be allowed: ' + JSON.stringify(own));
        const read = guests.guestScopeVerdict('brain_read', { name: 'identity.md' }, guest);
        assert(read.allowed === true, 'reads are not a write and must not be held to the write container: ' + JSON.stringify(read));
        const other = guests.guestScopeVerdict('msg_send', { channel: 'c1', text: 'hi' }, guest);
        assert(other.allowed === true, 'a verb with no brain path is held by its own gate, not this one: ' + JSON.stringify(other));
    });

    // ------------------------------------------------------------------ G4 ---
    await pin('G4 containment resolves UP: a team guest sees its own org and dept', async () => {
        const teams = require('../lib/teams');
        const org = teams.createOrg('t1275-org-' + process.pid, 'T1275');
        const dept = teams.createDept(org.id, 'eng');
        const team = teams.createTeam(dept.id, 'platform');
        const teamGuest = 'team:' + team.id;
        assert(guests.tenantVisible('org:' + org.id, teamGuest) === true,
            'a team guest must see its own ORG channel (containment resolves up)');
        assert(guests.tenantVisible('dept:' + dept.id, teamGuest) === true,
            'a team guest must see its own DEPT channel');
        assert(guests.tenantVisible('team:' + team.id, teamGuest) === true,
            'a team guest must still see its own team channel');
        const deptGuest = 'dept:' + dept.id;
        assert(guests.tenantVisible('org:' + org.id, deptGuest) === true,
            'a dept guest must see its own org channel');
    });

    await pin('G4b CONTROL: another tenant stays invisible, and an org guest still sees its teams', async () => {
        const teams = require('../lib/teams');
        const mine = teams.createOrg('t1275-mine-' + process.pid, 'Mine');
        const mineDept = teams.createDept(mine.id, 'eng');
        const mineTeam = teams.createTeam(mineDept.id, 'platform');
        const other = teams.createOrg('t1275-other-' + process.pid, 'Other');
        const otherTeam = teams.createTeam(teams.createDept(other.id, 'eng').id, 'platform');
        assert(guests.tenantVisible('org:' + other.id, 'team:' + mineTeam.id) === false,
            'another org must stay invisible to a team guest');
        assert(guests.tenantVisible('team:' + otherTeam.id, 'team:' + mineTeam.id) === false,
            'another team must stay invisible');
        assert(guests.tenantVisible('team:' + mineTeam.id, 'org:' + mine.id) === true,
            'an org guest must still see the teams inside it');
        assert(guests.tenantVisible(null, 'team:' + mineTeam.id) === true,
            'an unscoped channel stays public (the legacy read rule)');
    });

    // ------------------------------------------------------------------ G5 ---
    await pin('G5 a tenant refusal is traced: one operator line AND one audit row', async () => {
        const trace = require('../lib/tenant-trace');
        const audit = require('../lib/audit');
        const ledgerOf = () => { const l = audit.getLedger() || {}; return Array.isArray(l) ? l : (Array.isArray(l.entries) ? l.entries : []); };
        const before = ledgerOf().length;
        const res = trace.traceTenantRefusal({
            rule: 'tenant-channel-write',
            actor: 'guest:g5',
            container: 'org:acme',
            tool: 'msg_send',
            code: 'E_TENANT_CHANNEL',
            detail: 'channel "c-org2" belongs to another tenant'
        });
        assert(res.line.includes('actor=guest:g5'), 'the operator line must name the actor: ' + res.line);
        assert(res.line.includes('container=org:acme'), 'the operator line must name the container: ' + res.line);
        assert(res.line.includes('tenant-channel-write'), 'the operator line must name the rule: ' + res.line);
        assert(res.audited === true, 'the refusal must produce an audit row');
        const rows = ledgerOf();
        const row = rows.slice(before).find((r) => r && r.action === 'security:tenant_refused');
        assert(row, 'no security:tenant_refused row landed (rows before=' + before + ', after=' + rows.length + ')');
        const payload = row.data || row.details || row;
        assert(JSON.stringify(payload).includes('guest:g5'), 'the audit row must name the actor: ' + JSON.stringify(payload).slice(0, 200));
        assert(JSON.stringify(payload).includes('org:acme'), 'the audit row must name the container: ' + JSON.stringify(payload).slice(0, 200));
        // A trace never carries a credential: the row is evidence, not a leak.
        assert(!/vguest_|vopcap_|vant_[a-z0-9]{8}/i.test(JSON.stringify(payload)), 'the audit row leaked a token');
    });

    // ------------------------------------------------------------------ G6 ---
    await pin('G6 CONTROL: the operator lane is untouched (a shared key resolves, no guest scope)', async () => {
        const cred = doorAuth.resolveCredential({ authorization: 'Bearer operator-shared-key' });
        assert(cred.ok && cred.kind === 'shared', 'the shared key must resolve from Bearer: ' + JSON.stringify(cred));
        const operatorWrite = guests.guestScopeVerdict('brain_write', { name: 'identity.md' }, null);
        assert(operatorWrite.allowed === false && operatorWrite.code === 'E_GUEST_SCOPE',
            'the guest scope policy refuses a caller with no guest identity (it is only consulted for guests)');
        const guestFree = guests.authorize('brain_write', { isGuest: false });
        assert(guestFree.allowed === true, 'a non-guest is unaffected by the guest role gate');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        for (const f of failures) console.log('  FAILED: ' + f);
        process.exitCode = 1;
    }
    // The scratch brain is reaped by tests/scratch-brain.js on exit.
})().catch((e) => {
    console.error('SUITE ERROR:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
});
