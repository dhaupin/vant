#!/usr/bin/env node
/**
 * Round 71 - a guest whose tenant filter THREW read as a tenant with no crew.
 *
 * The door's per-tenant roster filter (pass 213, H5 of #185) is fail-closed by
 * design, and stays that way:
 *
 *   } catch (e) { /* filter failure => honest empty roster, never a crash *\/ }
 *       if (guestTool === 'agent_list') result = Object.assign({}, result, { agents: [], count: 0 });
 *
 * The rows were withheld correctly - but the ANSWER was the same one a tenant
 * with an empty crew gets. A missing `lib/guests`, a throwing matcher or a
 * damaged scope store therefore read to the caller as "this tenant has no
 * agents": denial read as absence, and nothing on the operator surface said a
 * filter had failed at all.
 *
 * The door now withholds every row AND names the verdict:
 *   { agents: [], count: 0, tenantFilter: { applied: true, failed: true,
 *     code: 'E_TENANT_FILTER', scopeOwner, error } }
 * plus an `mcp:auth:failed` bus event (`method: 'guest_tenant_filter_failed'`).
 * A healthy filter says so the other way: `{ applied: true, failed: false }`.
 * A non-array roster is withheld too (it cannot be filtered).
 *
 * Which pins are discriminating: R71-T2 (the failed verdict), R71-T3 (the bus
 * event) and R71-T4 (the healthy marker) fail on the pre-fix door. R71-T1,
 * R71-T5 and R71-T6 are CONTROLS that pass in both trees: the healthy filter
 * still shows only its own member, a bare guest is still honestly empty, and
 * the real matcher still works after the fault is lifted. The FIRST half of
 * T2 (rows withheld) is also a control - it holds before and after the fix,
 * because the fix must never widen a roster.
 *
 * Run: node tests/audit-round71-tenantfilter.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r71tf-'));
process.env.VANT_GATE_QUIET = '1';
process.env.VANT_GUESTS_MAX = '500';
process.env.VANT_TMP_ROOT = path.join(tmp, 'tmp-space');
// (vant#684) this suite drives agent_list through the door; opt into the full
// surface so the default core tier does not hide the roster tool.
process.env.VANT_TOOL_TIER = 'all';

const BRAIN = require('./scratch-brain').scratchBrain('r71tenant');

// The operator caps a real pod holds (the F-1 two-layer trap: boot scopes do
// not flip DEFAULT_CAPABILITIES, so a headless suite grants them explicitly -
// the same way `vant org demo` does).
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });

const teams = require(path.join(ROOT, 'lib', 'teams'));
const agents = require(path.join(ROOT, 'lib', 'agents'));
const guests = require(path.join(ROOT, 'lib', 'guests'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));
const event = require(path.join(ROOT, 'lib', 'event'));

const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

let passed = 0;
let failed = 0;
const results = [];
const pin = async (name, fn) => {
    try {
        await fn();
        passed++;
        results.push('  \u2713 ' + name);
    } catch (e) {
        failed++;
        results.push('  \u2717 ' + name + ': ' + (e && e.message ? e.message : String(e)));
    }
};

const freePort = () => new Promise((resolve) => {
    const srv = require('net').createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
});

(async () => {
    console.log('\n\ud83c\udfab GUEST ROSTER FILTER: A FAILURE MUST NOT READ AS AN EMPTY TENANT\n');

    // ---- build one tenant with exactly one member, plus a stranger ----------
    const org = teams.createOrg('R71Org' + uniq);
    const dept = teams.createDept(org.id, 'R71Dept' + uniq);
    const team = teams.createTeam('R71Team' + uniq, { dept: dept.id });
    if (org.error || dept.error || team.error) {
        console.error('setup refused: ' + JSON.stringify({ org, dept, team }).slice(0, 400));
        process.exit(1);
    }
    const mine = agents.spawn({ name: 'R71Mine' + uniq });
    const stranger = agents.spawn({ name: 'R71Stranger' + uniq });
    if (mine.error || stranger.error) {
        console.error('spawn refused: ' + (mine.error || stranger.error));
        process.exit(1);
    }
    const asg = teams.assign(mine.id, { team: team.id });
    if (asg && asg.error) {
        console.error('assign refused: ' + asg.error);
        process.exit(1);
    }
    const teamTok = guests.issue('r71-team-guest-' + uniq, { role: 'human', scopeOwner: 'team:' + team.id }).token;
    const bareTok = guests.issue('r71-bare-guest-' + uniq, { role: 'human' }).token;

    const port = await freePort();
    const call = async (hdrs) => {
        const res = await fetch('http://127.0.0.1:' + port + '/mcp/exec', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, hdrs || {}),
            body: JSON.stringify({ tool: 'agent_list', args: {} })
        });
        const body = await res.json();
        return body && body.result;
    };
    const namesOf = (r) => (r && Array.isArray(r.agents)) ? r.agents.map(a => a.name) : null;

    await mcp.start({ port, silent: true });
    const realMatcher = guests.tenantAgentVisible;
    try {
        // T1 CONTROL: the healthy filter still shows ONLY the tenant's member.
        await pin('R71-T1 CONTROL: a team guest sees only its own member', async () => {
            const view = await call({ Authorization: 'Bearer ' + teamTok });
            assert.deepStrictEqual(namesOf(view), [mine.name], 'guest roster: ' + JSON.stringify(namesOf(view)));
            assert.strictEqual(view.count, 1, 'count: ' + view.count);
        });

        // T4: the healthy answer NAMES its verdict (red pre-fix: no marker).
        await pin('R71-T4 a healthy filtered answer carries tenantFilter failed:false', async () => {
            const view = await call({ Authorization: 'Bearer ' + teamTok });
            assert.ok(view && view.tenantFilter, 'no tenantFilter on the answer: ' + JSON.stringify(view).slice(0, 200));
            assert.strictEqual(view.tenantFilter.applied, true);
            assert.strictEqual(view.tenantFilter.failed, false);
            assert.strictEqual(view.tenantFilter.scopeOwner, 'team:' + team.id);
        });

        // T5 CONTROL: an unscoped guest is still honestly empty.
        await pin('R71-T5 CONTROL: a bare guest sees an empty roster', async () => {
            const view = await call({ Authorization: 'Bearer ' + bareTok });
            assert.deepStrictEqual(namesOf(view), [], 'bare guest roster: ' + JSON.stringify(namesOf(view)));
        });

        // ---- the fault: the matcher throws inside the door's filter ----------
        const seen = [];
        const tap = (d) => { seen.push(d); };
        event.on('mcp:auth:failed', tap);
        guests.tenantAgentVisible = () => { throw new Error('R71 forced tenant-gate fault'); };
        try {
            const view = await call({ Authorization: 'Bearer ' + teamTok });

            // T2: withheld AND named (red pre-fix on the verdict half).
            await pin('R71-T2 a throwing filter withholds every row and names E_TENANT_FILTER', async () => {
                assert.deepStrictEqual(namesOf(view), [], 'rows leaked: ' + JSON.stringify(namesOf(view)));
                assert.strictEqual(view.count, 0, 'count: ' + view.count);
                assert.ok(view.tenantFilter, 'a failed filter answered like an empty tenant: ' + JSON.stringify(view).slice(0, 200));
                assert.strictEqual(view.tenantFilter.failed, true);
                assert.strictEqual(view.tenantFilter.code, 'E_TENANT_FILTER');
                assert.match(String(view.tenantFilter.error), /forced tenant-gate fault/);
            });

            // T3: the fault reaches the bus (red pre-fix: nothing was emitted).
            await pin('R71-T3 the failed filter emits mcp:auth:failed', async () => {
                const hit = seen.find(d => d && d.method === 'guest_tenant_filter_failed');
                assert.ok(hit, 'no guest_tenant_filter_failed event: ' + JSON.stringify(seen).slice(0, 300));
                assert.strictEqual(hit.tool, 'agent_list');
                assert.match(String(hit.error), /forced tenant-gate fault/);
            });
        } finally {
            guests.tenantAgentVisible = realMatcher;
            event.off('mcp:auth:failed', tap);
        }

        // T6 CONTROL: with the real matcher back, the tenant view is intact.
        await pin('R71-T6 CONTROL: the real matcher answers again after the fault', async () => {
            const view = await call({ Authorization: 'Bearer ' + teamTok });
            assert.deepStrictEqual(namesOf(view), [mine.name], 'roster after restore: ' + JSON.stringify(namesOf(view)));
            assert.strictEqual(view.count, 1, 'count after restore: ' + view.count);
        });
    } finally {
        await mcp.stop();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    }

    console.log(results.join('\n'));
    console.log(`\n${passed} passed, ${failed} failed  (brain ${BRAIN})`);
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error('suite fault: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
