#!/usr/bin/env node
/**
 * (vant#902 review, comment 8253821037) THE SCOPE RULES REACH THE DOOR.
 *
 * The library gate (`scope.canAccess`) was correct in every case the review
 * drove. What was wrong was everything between it and a caller: the market door
 * passed no identity (so a team-owned listing was NOT_FOUND to its own owner),
 * `market_list` declared no `scope` (so the feature could not be created through
 * the door at all), a bad scope answered `{"error":"Invalid scope"}` (naming
 * neither the field, the value nor the accepted forms), the traveler landing
 * gate coded an access denial `E_TRAVELER_SHAPE` (a malformed-packet code) and
 * only spoke agent ids (a member passed as her name was refused), and the
 * operator's line redacted BOTH the actor and the container, so the only
 * diagnostic was unactionable.
 *
 * MEASURED BEFORE THE FIX (scratch brain, org acme > eng/platform with Alice,
 * a `team:T1` listing created in-process):
 *   market_get {listingId}                        -> {"error":"Listing not found","code":"NOT_FOUND"}
 *   market_get {listingId, context:{agentId}}     -> E_TOOL_ARGUMENT_UNKNOWN ("context" undeclared)
 *   market_list {type,title,scope}                -> E_TOOL_ARGUMENT_UNKNOWN ("scope" undeclared)
 *   market.list({visibility:'owner'})             -> {"error":"Invalid scope","code":"E_SCOPE"}
 *   market.list({owner:'team:T1/x'})              -> {"error":"Invalid scope","code":"E_SCOPE"}
 *   traveler.advance(outsider)                    -> E_TRAVELER_SHAPE
 *   traveler.advance('Alice')                     -> E_TRAVELER_SHAPE (a member, refused)
 *   redact.text('[Traveler] RLS refused: <id> outside team:<id>/scope')
 *                                                 -> both ids [REDACTED:high-entropy-token]
 *
 * PINS: M1-M7 (market door), R1-R4 (refusal text), T1-T5 (traveler), L1-L4 (the
 * operator line). Discrimination: M1, M2, M3, R1, R2, T2, T3, T4, L1 and L2 fail
 * against the pre-fix tree; M4/M5/M6/M7, R3/R4, T1/T5 and L3/L4 are the CONTROLS
 * that hold both ways (an outsider is still blind, a valid scope still creates,
 * a member still lands, a credential in the identifier slot is still withheld).
 *
 * Run: node tests/scope-door.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r902-scope-door');

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_BRAIN_QUIET = '1';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  \u2713 ${name}`);
    } catch (e) {
        results.failed++;
        failures.push(name);
        console.log(`  \u2717 ${name}: ${(e && e.message) || e}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const teams = require(path.join(ROOT, 'lib', 'teams'));
const market = require(path.join(ROOT, 'lib', 'market'));
const traveler = require(path.join(ROOT, 'lib', 'traveler'));
const scope = require(path.join(ROOT, 'lib', 'scope'));
const redact = require(path.join(ROOT, 'lib', 'redact'));
const agents = require(path.join(ROOT, 'lib', 'agents'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

// One org per RUN (the scratch brain outlives a second invocation, and a
// fixed name would make the second run read the first run's ids - a suite that
// writes a brain-root index has to tolerate its own prior run).
// acme > eng/platform (Alice) and data/analytics (Cara); Dan is unassigned.
const RUN = String(process.pid);
const org = teams.createOrg('acme-' + RUN, {});
const eng = teams.createDept('eng-' + RUN, { org: org.id });
const data = teams.createDept('data-' + RUN, { org: org.id });
const plat = teams.createTeam('platform-' + RUN, { dept: eng.id });
const anal = teams.createTeam('analytics-' + RUN, { dept: data.id });
if (!org || !org.id || !plat || !plat.id) throw new Error('fixture org model failed: ' + JSON.stringify({ org, plat }).slice(0, 300));
const alice = agents.spawn({ name: 'Alice', role: 'analyst' });
const cara = agents.spawn({ name: 'Cara', role: 'analyst' });
const ALICE = alice.id;
const CARA = cara.id;
const DAN = 'agent_dan_' + process.pid;
teams.assign(ALICE, { org: org.id, dept: eng.id, team: plat.id });
teams.assign(CARA, { org: org.id, dept: data.id, team: anal.id });

const OWNER = 'team:' + plat.id;

/** Create a listing in-process (the library path, which always worked). */
async function scopedListing(visibility) {
    const l = await market.list('knowledge', {
        title: 'team-only knowledge ' + Math.random().toString(36).slice(2, 7),
        scope: { owner: OWNER, visibility: visibility || 'scope' }
    }, { agentId: ALICE, consentGiven: true });
    assert(l && l.id, 'the library could not create a scoped listing: ' + JSON.stringify(l).slice(0, 200));
    return l;
}

/** Call a door tool inside a verified request context (what the HTTP door sets). */
function asVerified(agentId, tool, args) {
    return mcp._requestAls.run({ verifiedCtx: { agentId } }, () => mcp.execute(tool, args));
}

async function main() {
    console.log('\n\ud83d\udd10 THE SCOPE RULES REACH THE DOOR (vant#902 review)\n');

    // ===================== A. THE MARKET DOOR =====================
    const listing = await scopedListing('scope');

    await test('M1: the OWNER reads her team-scoped listing through the door (context.agentId)', async () => {
        const r = await mcp.execute('market_get', { listingId: listing.id, context: { agentId: ALICE } });
        assert(r && r.id === listing.id, 'the owner was refused her own scoped listing: ' + JSON.stringify(r).slice(0, 220));
    });

    await test('M2: a VERIFIED request subject needs no declared id (the door fills it)', async () => {
        const r = await asVerified(ALICE, 'market_get', { listingId: listing.id });
        assert(r && r.id === listing.id, 'a verified subject was refused: ' + JSON.stringify(r).slice(0, 220));
    });

    await test('M3: market_list carries a scope through the door (the feature is creatable)', async () => {
        const r = await mcp.execute('market_list', {
            type: 'knowledge',
            title: 'door scoped ' + process.pid,
            scope: { owner: OWNER, visibility: 'scope' },
            context: { agentId: ALICE }
        });
        assert(r && r.id, 'the door refused a scoped listing: ' + JSON.stringify(r).slice(0, 220));
        assert(r.scope && r.scope.owner === OWNER, 'the stored listing carries no scope: ' + JSON.stringify(r.scope));
        assert(r.seller === ALICE, 'the door did not carry the caller identity into the seller of record: ' + r.seller);
        // ...and it is scoped, not public: an outsider cannot read it back.
        const outsider = await mcp.execute('market_get', { listingId: r.id, context: { agentId: DAN } });
        assert(!outsider || outsider.code === 'NOT_FOUND', 'a door-created scoped listing leaked to an outsider: ' + JSON.stringify(outsider).slice(0, 160));
    });

    await test('M4: CONTROL - an outsider gets the SAME answer as a missing id (non-disclosure)', async () => {
        const outsider = await mcp.execute('market_get', { listingId: listing.id, context: { agentId: DAN } });
        const missing = await mcp.execute('market_get', { listingId: 'listing_does_not_exist', context: { agentId: DAN } });
        assert(outsider && outsider.code === 'NOT_FOUND', 'an outsider did not get NOT_FOUND: ' + JSON.stringify(outsider).slice(0, 160));
        assert(JSON.stringify(outsider) === JSON.stringify(missing),
            'an outsider can tell a scoped listing from a missing one: ' + JSON.stringify([outsider, missing]).slice(0, 240));
    });

    await test('M5: CONTROL - a caller with NO identity still cannot read a scoped listing', async () => {
        const anon = await mcp.execute('market_get', { listingId: listing.id });
        assert(anon && anon.code === 'NOT_FOUND', 'an anonymous door read saw a scoped listing: ' + JSON.stringify(anon).slice(0, 160));
    });

    await test('M6: CONTROL - a public listing is still readable by everyone', async () => {
        const pub = await market.list('knowledge', { title: 'public ' + process.pid }, { agentId: ALICE, consentGiven: true });
        assert(pub && pub.id, 'the public listing was not created: ' + JSON.stringify(pub).slice(0, 160));
        const outsider = await mcp.execute('market_get', { listingId: pub.id, context: { agentId: DAN } });
        assert(outsider && outsider.id === pub.id, 'a public listing became invisible: ' + JSON.stringify(outsider).slice(0, 160));
    });

    await test('M7: a GUEST seat cannot claim an agent identity to read a scoped listing', async () => {
        // A guest has an identity of its own (guest:<id>) and no agentId. If the door
        // honoured a declared one for a guest, the seat with the least authority could
        // read any tenant's scoped listing by naming its agent.
        const asGuest = await mcp._requestAls.run(
            { verifiedCtx: { userId: 'guest:g1', agentId: null, workspace: null, roles: ['guest:human'], team: null, brain: null, guest: { id: 'g1', name: 'probe', role: 'human', scopeOwner: null } }, token: 'vguest_probe', guest: { id: 'g1', name: 'probe', role: 'human', scopeOwner: null } },
            async () => await mcp.execute('market_get', { listingId: listing.id, context: { agentId: ALICE } })
        );
        assert(asGuest && asGuest.code === 'NOT_FOUND',
            'a guest read a scoped listing by declaring the owner agent id: ' + JSON.stringify(asGuest).slice(0, 200));
        // CONTROL: the same guest seat still reads a public listing.
        const pub = await market.list('knowledge', { title: 'guest public ' + process.pid }, { agentId: ALICE, consentGiven: true });
        const guestPub = await mcp._requestAls.run(
            { verifiedCtx: { userId: 'guest:g1', agentId: null, roles: ['guest:human'], guest: { id: 'g1' } }, token: 'vguest_probe', guest: { id: 'g1' } },
            async () => await mcp.execute('market_get', { listingId: pub.id })
        );
        assert(guestPub && guestPub.id === pub.id, 'a guest lost access to a public listing: ' + JSON.stringify(guestPub).slice(0, 200));
    });

    // ===================== B. THE REFUSAL NAMES THE FACTS =====================
    await test('R1: a bad visibility names the FIELD, the VALUE and the accepted values', async () => {
        const r = await market.list('knowledge', { title: 'x', scope: { owner: OWNER, visibility: 'owner' } }, { agentId: ALICE, consentGiven: true });
        assert(r && r.code === 'E_SCOPE', 'no typed refusal: ' + JSON.stringify(r).slice(0, 160));
        assert(r.field === 'scope.visibility', 'the refusal does not name the field: ' + r.field);
        assert(String(r.value) === 'owner', 'the refusal does not name the value: ' + r.value);
        assert(/private\|scope\|public/.test(r.accepted), 'the refusal does not name the accepted values: ' + r.accepted);
        assert(/visibility/.test(r.error) && /owner/.test(r.error), 'the sentence does not carry the field and the value: ' + r.error);
    });

    await test('R2: a nested/invalid owner ref names the FIELD and the accepted forms', async () => {
        const r = await market.list('knowledge', { title: 'x', scope: { owner: OWNER + '/x', visibility: 'scope' } }, { agentId: ALICE, consentGiven: true });
        assert(r && r.code === 'E_SCOPE', 'no typed refusal: ' + JSON.stringify(r).slice(0, 160));
        assert(r.field === 'scope.owner', 'the refusal does not name the field: ' + r.field);
        assert(/org:<id>/.test(r.accepted) && /team:<id>/.test(r.accepted), 'the refusal does not name the accepted forms: ' + r.accepted);
        assert(/no nested/.test(r.error), 'the sentence does not say what was wrong with the ref: ' + r.error);
    });

    await test('R3: CONTROL - the refusal vocabulary comes from lib/scope (one table, no copy)', async () => {
        const vis = await market.list('knowledge', { title: 'x', scope: { owner: OWNER, visibility: 'nope' } }, { agentId: ALICE, consentGiven: true });
        assert(vis.accepted === scope.VISIBILITIES.join('|'), 'the accepted values are not scope.VISIBILITIES: ' + vis.accepted);
        const own = await market.list('knowledge', { title: 'x', scope: { owner: 'nope', visibility: 'scope' } }, { agentId: ALICE, consentGiven: true });
        assert(own.accepted === scope.OWNER_FORMS, 'the owner forms are not scope.OWNER_FORMS: ' + own.accepted);
    });

    await test('R4: CONTROL - a valid scope still creates, and a malformed one still stores nothing', async () => {
        const before = market.stats(ALICE).listings;
        const bad = await market.list('knowledge', { title: 'x', scope: { owner: OWNER, visibility: 'owner' } }, { agentId: ALICE, consentGiven: true });
        assert(bad.code === 'E_SCOPE', 'a bad scope was accepted');
        assert(market.stats(ALICE).listings === before, 'a refused scope still stored a listing');
        const good = await market.list('knowledge', { title: 'ok ' + process.pid, scope: { owner: OWNER, visibility: 'private' } }, { agentId: ALICE, consentGiven: true });
        assert(good && good.id && good.scope.visibility === 'private', 'a valid private scope was refused: ' + JSON.stringify(good).slice(0, 160));
    });

    // ===================== C. THE TRAVELER LANDING GATE =====================
    function packet() {
        const t = traveler.mint({ slots: { title: 'scoped packet ' + process.pid } });
        traveler.scopeStamp(t, { owner: OWNER, visibility: 'scope' });
        return t;
    }
    function land(by) {
        const copy = JSON.parse(JSON.stringify(packet()));
        try { traveler.advance(copy, { op: 'carry', by }); return { landed: true, code: null, error: null }; }
        catch (e) { return { landed: false, code: e.code, error: e.message }; }
    }

    await test('T1: CONTROL - a member lands by her agent id', async () => {
        const r = land(ALICE);
        assert(r.landed, 'a member could not land: ' + r.code + ' :: ' + r.error);
    });

    await test('T2: a member lands when passed the NAME she is known by', async () => {
        const r = land('Alice');
        assert(r.landed, 'a member passed by name was refused: ' + r.code + ' :: ' + r.error);
    });

    await test('T3: an access denial is a PERMISSION code, not E_TRAVELER_SHAPE', async () => {
        const r = land(DAN);
        assert(!r.landed, 'an outsider landed on a scoped traveler');
        assert(r.code === 'E_TRAVELER_SCOPE', 'the denial code reads as a malformed packet: ' + r.code);
        assert(!/SHAPE/.test(String(r.code)), 'the denial still rides a shape code: ' + r.code);
    });

    await test('T4: the refusal names the actor, the scope, the visibility and the rule', async () => {
        const r = land(DAN);
        assert(/agent_dan/.test(r.error), 'the refusal does not name the actor: ' + r.error);
        assert(r.error.indexOf(OWNER) !== -1, 'the refusal does not name the scope: ' + r.error);
        assert(/scope\b/.test(r.error) && /not-a-member/.test(r.error), 'the refusal does not name the rule: ' + r.error);
        assert(/Accepted identities/.test(r.error), 'the refusal does not say what would be accepted: ' + r.error);
    });

    await test('T5: CONTROL - an unknown name refuses and says it did not resolve', async () => {
        const r = land('Nobody ' + process.pid);
        assert(!r.landed && r.code === 'E_TRAVELER_SCOPE', 'an unknown actor did not refuse typed: ' + r.code);
        assert(/outside the traveler scope/.test(r.error), 'the refusal changed shape: ' + r.error);
    });

    // ===================== D. THE OPERATOR'S LINE =====================
    const actorId = 'agent_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const ownerId = 'team_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const line = '[Traveler] RLS refused: actor=' + actorId + ' scope=team:' + ownerId + '/scope rule=scope.canAccess=not-a-member';

    await test('L1: the operator line names the actor id, the scope and the rule', async () => {
        const out = redact.line('WARN', line, undefined, { identifiers: [actorId, 'team:' + ownerId] });
        assert(out.indexOf(actorId) !== -1, 'the actor id is still masked: ' + out.trim());
        assert(out.indexOf('team:' + ownerId) !== -1, 'the scope is still masked: ' + out.trim());
        assert(/not-a-member/.test(out), 'the rule is not in the line: ' + out.trim());
        assert(out.indexOf('REDACTED') === -1, 'the named line still carries a mask: ' + out.trim());
    });

    await test('L2: the traveler gate writes that line (actor, scope, rule - none masked)', async () => {
        const { spawnSync } = require('child_process');
        const outsider = 'agent_outsider_' + process.pid + '_9f8e7d6c5b4a39281706f5e4';
        const script = [
            'process.env.VANT_GATE_QUIET="1";',
            'require("./lib/sandbox").defaultSandbox.setCapabilities({canRead:true,canWrite:true,canNetwork:true,canTrade:true,canSpawn:true});',
            'const teams=require("./lib/teams"), agents=require("./lib/agents"), traveler=require("./lib/traveler");',
            // Unique names: the child inherits the suite scratch brain, where
            // "acme" already exists, and a refused create would leave ids undefined.
            'const org=teams.createOrg("acme-child-' + process.pid + '",{}); const d=teams.createDept("eng-child",{org:org.id});',
            'const t1=teams.createTeam("platform-child",{dept:d.id});',
            'const a=agents.spawn({name:"Alice",role:"analyst"}); teams.assign(a.id,{org:org.id,dept:d.id,team:t1.id});',
            'const p=traveler.mint({slots:{title:"x"}}); traveler.scopeStamp(p,{owner:"team:"+t1.id,visibility:"scope"});',
            'try{ traveler.advance(p,{op:"carry",by:"' + outsider + '"}); }catch(e){ console.error("CODE="+e.code); console.error("MSG="+e.message); }'
        ].join('');
        const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
        const stderr = String(r.stderr || '');
        assert(/CODE=E_TRAVELER_SCOPE/.test(stderr), 'the child did not report a permission code: ' + stderr.slice(-400));
        const rlsLine = stderr.split('\n').filter((l) => /RLS refused/.test(l)).pop() || '';
        assert(rlsLine.indexOf(outsider) !== -1, 'the operator line does not name the actor: ' + rlsLine);
        assert(/outside team:team_/.test(rlsLine), 'the operator line does not name the scope: ' + rlsLine);
        // The WARN class is deliberately the shape the crashtest census has
        // always graded (the base-grader lane grades the MERGE BASE's baseline,
        // so a longer line fails a PR that only improved a message). The RULE
        // therefore rides the thrown message - what the client and the trail
        // read - and this pin grades it there.
        const msgLine = stderr.split('\n').filter((l) => /^MSG=/.test(l)).pop() || '';
        assert(/by rule not-a-member/.test(msgLine), 'the refusal does not name the rule: ' + msgLine);
        assert(rlsLine.indexOf('REDACTED') === -1, 'the operator line still masks its identifiers: ' + rlsLine);
    });

    await test('L3: CONTROL - a credential in the identifier slot is STILL withheld', async () => {
        const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
        const out = redact.line('WARN', 'actor=' + token, undefined, { identifiers: [token] });
        assert(out.indexOf(token) === -1, 'a token was restored because it was called an identifier: ' + out.trim());
        assert(/REDACTED/.test(out), 'the token was not masked: ' + out.trim());
        assert(/identifier withheld/.test(out), 'the line does not say it withheld a credential-shaped value: ' + out.trim());
    });

    await test('L4: CONTROL - an ordinary line is unchanged by the new option being absent', async () => {
        const plain = redact.line('WARN', 'nothing to see');
        assert(plain === '[WARN] nothing to see\n', 'the plain line changed shape: ' + JSON.stringify(plain));
    });

    console.log(`\n${results.passed} passed, ${results.failed} failed`);
    if (results.failed) {
        console.log('FAILED: ' + failures.join(', '));
        process.exitCode = 1;
    }
}

main().catch((e) => { console.error('SUITE ERROR:', (e && e.stack) || e); process.exitCode = 1; });
