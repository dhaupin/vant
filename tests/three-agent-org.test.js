#!/usr/bin/env node
/**
 * The self-building frame, dogfooded: the INSTALL's own crew and workspaces
 * run the mesh org and the ISO 9001 line, and the traveler keeps the receipts.
 *
 * Three reusable subagents (line steward, QA auditor, mesh steward) are
 * spawned through lib/agents, each provisioned into its own habitat
 * workspace, then put through two real scenarios against real code:
 *
 *   - the ISO 9001 line: a scoped traveler minted under the team org, routed
 *     through four stations whose signers are the agents themselves
 *     (carriers.carry), with every station's work item delegated, completed
 *     and approved through the crew ledger;
 *   - the mesh org: three registry nodes reach consensus on ratifying the
 *     line, and the auditor walk (carriers.replay) certifies it afterwards.
 *
 * Nothing is mocked: agents, habitat RLS, teams, travelers, carriers and
 * consensus are the shipped modules. Hermetic: scratch brain, terminated crew.
 *
 * Run: node tests/three-agent-org.test.js
 */

'use strict';
require('./scratch-brain').scratchBrain('three-agent-org');

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
function test(name, ok, detail) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}${detail ? ': ' + detail : ''}`); }
}

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
const sudo = require(path.join(ROOT, 'lib', 'sudo'));
const agents = require(path.join(ROOT, 'lib', 'agents'));
const habitatMod = require(path.join(ROOT, 'lib', 'habitat'));
const teams = require(path.join(ROOT, 'lib', 'teams'));
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const carriers = require(path.join(ROOT, 'lib', 'carriers'));
const registry = require(path.join(ROOT, 'lib', 'node-registry'));
const consensus = require(path.join(ROOT, 'lib', 'consensus'));

// The in-process posture the crew suites use: capabilities granted, one
// sudo scope so writes are not refused by an unconfigured sandbox.
sandbox.defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canNetwork: true, canExec: true, canTrade: true
});
sudo.grant('default', 'write');

(async () => {
    console.log('\n🧑‍🏭 THREE-AGENT ORG DOGFOOD — crew + workspaces + travelers + mesh\n');

    const habitat = await habitatMod.getSharedReady();

    // ---- the org fixture: org -> dept -> team, then the crew --------------
    const rp = Date.now().toString(36);
    const org = teams.createOrg('dogfood-o-' + rp);
    const dep = teams.createDept('dogfood-d-' + rp, { org: org.id });
    const tm = teams.createTeam('dogfood-t-' + rp, { dept: dep.id });
    test('org fixture assembles (org -> dept -> team)',
        !!(org && org.id && dep && dep.id && tm && tm.id),
        JSON.stringify({ org: org && org.error, dep: dep && dep.error, tm: tm && tm.error }));

    const roster = [
        { name: 'LineSteward', role: 'line-steward', ws: 'ws-line' },
        { name: 'QAAuditor', role: 'qa-auditor', ws: 'ws-qa' },
        { name: 'MeshSteward', role: 'mesh-steward', ws: 'ws-mesh' }
    ];
    const crew = roster.map((spec) => {
        const spawned = agents.spawn({ name: spec.name, role: spec.role, team: tm.id, workspace: spec.ws });
        return { ...spec, agent: spawned, id: spawned && spawned.id };
    });
    test('three reusable subagents spawn (line steward, QA auditor, mesh steward)',
        crew.every((c) => c.id) && new Set(crew.map((c) => c.id)).size === 3,
        JSON.stringify(crew.map((c) => c.agent && c.agent.error)));

    // ---- workspaces: spawn provisioned one per subagent (the install seam) -
    const contexts = {};
    for (const c of crew) contexts[c.id] = { ctx: habitat.agentContext(c.id) };
    test('each subagent is provisioned into its OWN workspace',
        crew.every((c) => contexts[c.id].ctx && contexts[c.id].ctx.workspace === c.ws),
        JSON.stringify(crew.map((c) => contexts[c.id].ctx && contexts[c.id].ctx.workspace)));

    // ---- RLS: a line record in ws-line is invisible to the other two ------
    habitat.setPolicy('line-record', { container: 'ws-line' });
    const lineCtx = contexts[crew[0].id].ctx;
    const qaCtx = contexts[crew[1].id].ctx;
    const meshCtx = contexts[crew[2].id].ctx;
    test('workspace isolation: the line record admits only its own workspace',
        habitat.canSync(lineCtx, 'line-record', 'read') === true &&
        habitat.canSync(qaCtx, 'line-record', 'read') === false &&
        habitat.canSync(meshCtx, 'line-record', 'read') === false &&
        habitat.containerAdmits(qaCtx, 'line-record') === false,
        JSON.stringify({
            line: habitat.canSync(lineCtx, 'line-record', 'read'),
            qa: habitat.canSync(qaCtx, 'line-record', 'read')
        }));

    // ---- the ISO 9001 line: the crew ARE the stations ---------------------
    for (const c of crew) {
        const assigned = teams.assign(c.id, { team: tm.id });
        test(`station ${c.role} joins the line team`, !(assigned && assigned.error),
            JSON.stringify(assigned && assigned.error));
    }

    const letter = traveler.mintScoped({
        from: 'line-start',
        slots: { title: 'wheel-9001', lot: 'L-2026-9001' },
        scope: { owner: 'team:' + tm.id, visibility: 'scope' }
    });
    const [line, qa, mesh] = crew.map((c) => c.id);
    const route = carriers.carry(letter, {
        template: [
            { op: 'mold', part: 'rim' },
            { op: 'cure', part: 'hub' },
            { op: 'barcode' },
            { op: 'ship' }
        ],
        stations: [
            { by: line, op: 'mold', part: { name: 'rim', alloy: 'al-6061' } },
            { by: line, op: 'cure', part: { name: 'hub', bearing: 'sealed' } },
            { by: qa, op: 'barcode', carrier: 'nsc9' },
            { by: mesh, op: 'ship' }
        ]
    });
    test('the ISO 9001 line routes all four stations, each signed by a crew member',
        route && route.ok === true && route.landed === 4 && route.built === true &&
        route.route.map((s) => s.by).join(',') === [line, line, qa, mesh].join(','),
        JSON.stringify({ ok: route && route.ok, landed: route && route.landed, by: route && route.route && route.route.map((s) => s.by) }));

    // ---- the crew ledger: every station is a delegated, approved work item -
    const work = [];
    for (const [i, c] of crew.entries()) {
        const queued = await agents.delegateAsync(c.id, {
            operation: 'act',
            options: { station: route.route[i].op, traveler: letter.id }
        });
        const polled = await agents.pollWork(c.id);
        const done = queued.workId
            ? await agents.completeWork(queued.workId, { ok: true, station: route.route[i].op })
            : null;
        const approved = queued.workId ? await agents.approve(queued.workId, { note: 'ISO 9001 8.5.2 sign-off' }) : null;
        work.push({ queued, polled, done, approved });
    }
    test('every station is a delegated work item, completed and approved',
        work.every((w) => w.queued && w.queued.workId && w.polled && !w.polled.error &&
            w.approved && !w.approved.error),
        JSON.stringify(work.map((w) => ({
            queued: w.queued && (w.queued.error || w.queued.status),
            polled: w.polled && (w.polled.error || 'ok'),
            approved: w.approved && (w.approved.error || w.approved.status)
        }))));

    // ---- the mesh org: three nodes ratify the line ------------------------
    for (const c of crew) {
        registry.register({ id: c.id, name: c.name, metadata: { role: c.role } });
    }
    const topic = 'ratify-line-' + rp;
    const ledger = await consensus.create(topic, { ballot: ['ratify', 'reject'], minQuorum: 3, threshold: 1 });
    const votes = [];
    for (const c of crew) votes.push(await consensus.vote(topic, 'ratify', c.id));
    const tally = consensus.tally(topic);
    test('the mesh org converges: three nodes vote, the tally leads ratify',
        ledger && !ledger.error && votes.every((v) => v && !v.error) &&
        tally && !tally.error && tally.totalVotes === 3 && tally.leading === 'ratify',
        JSON.stringify({ ledger: ledger && ledger.error, tally: tally && (tally.error || { votes: tally.totalVotes, leading: tally.leading }) }));

    // ---- the auditor walk certifies the line ------------------------------
    const walk = carriers.replay([route.letter]);
    test('the auditor walk certifies the line (no gaps, no rewrites)',
        walk && walk.ok === true && walk.gaps.length === 0 && walk.rewrites.length === 0,
        JSON.stringify(walk && { ok: walk.ok, gaps: walk.gaps.length, rewrites: walk.rewrites.length }));

    // ---- no residue: the crew is terminated ------------------------------
    for (const c of crew) await agents.terminate(c.id);
    await agents.flush();
    const rosterAfter = await agents.list();
    test('the crew terminates (no residue in the roster)',
        Array.isArray(rosterAfter) && rosterAfter.every((a) => !crew.some((c) => c.id === a.id)),
        JSON.stringify(Array.isArray(rosterAfter) ? rosterAfter.map((a) => a.id) : rosterAfter));

    console.log(`\n=== three-agent org: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed ? 1 : 0);
})().catch((e) => {
    console.error('THREW: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
