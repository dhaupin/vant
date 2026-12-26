#!/usr/bin/env node
/**
 * Open-gap regression: teams / forum / market / escrow stack walks read each
 * brain in its own active context.
 *
 * Pre-fix, every walk looped over brain.getStack() with
 * brain.pushBrain()/removeBrain(): pushBrain() is a no-op for a name already
 * on the stack and removeBrain() with no name is one too, so every row
 * carried the CURRENT brain's in-memory records (escrow even raised a bare
 * `getStatus is not defined` per brain). The walks now use withActiveBrain()
 * and read per-brain persisted snapshots without mutating the stack.
 *
 * Run from the repo root: node tests/open-gap-stack-walks.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

const CHILD = `'use strict';
const R = process.env.SW_ROOT;
const brain = require(R + '/lib/brain');
const teams = require(R + '/lib/teams');
const forum = require(R + '/lib/forum');
const market = require(R + '/lib/market');
const escrow = require(R + '/lib/escrow');
const out = {};
out.stackInitial = brain.getStack();
out.orgs = teams.listStackOrgs();
out.orgAlpha = teams.getStackOrg('org-alpha');
out.orgMissing = teams.getStackOrg('org-missing');
out.teams = teams.listStackTeams();
out.teamAlpha = teams.getStackTeam('team-alpha');
out.teamMissing = teams.getStackTeam('team-missing');
out.teamsFiltered = teams.listStackTeams({ dept: 'Dept-Beta' });
out.hierarchy = teams.getStackHierarchy();
out.forum = forum.getStackForumStatus();
out.intersections = forum.listStackIntersections();
out.market = market.getStackMarketStats();
brain.withActiveBrain('alpha', () => escrow.setBrainQuota(111));
brain.withActiveBrain('beta', () => escrow.setBrainQuota(222));
out.escrow = escrow.getStackEscrowStatus();
out.stackAfterReads = brain.getStack();
brain.loadStack(['beta', 'ghost-brain', 'alpha']);
out.ghostForum = forum.getStackForumStatus().byBrain['ghost-brain'];
out.ghostMarket = market.getStackMarketStats().byBrain['ghost-brain'];
out.ghostEscrow = escrow.getStackEscrowStatus().byBrain['ghost-brain'];
out.alphaWithGhost = teams.getStackOrg('org-alpha');
console.log('SWJSON ' + JSON.stringify(out));
`;

function seedTree(tree) {
    const w = (rel, value) => {
        const file = path.join(tree, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    };
    for (const brain of ['alpha', 'beta']) {
        w('models/private/' + brain + '/identity.md', '# ' + brain + '\n');
    }
    w('models/state.json', { stack: ['beta', 'alpha'], currentBrain: 'beta' });

    for (const [brain, org, team] of [['alpha', 'org-alpha', 'team-alpha'], ['beta', 'org-beta', 'team-beta']]) {
        w('models/private/' + brain + '/orgchart/teams.json', {
            orgs: [{ id: org, name: brain.charAt(0).toUpperCase() + brain.slice(1) + ' Org' }],
            depts: [{ id: 'dept-' + brain, name: 'Dept-' + brain, org }],
            teams: [{ id: team, name: 'Team-' + brain, dept: 'dept-' + brain }],
            roles: [{ id: 'role-' + brain, name: 'Role-' + brain, team }],
            assignments: [{ agentId: 'agent-' + brain, org, dept: 'dept-' + brain, team, role: 'role-' + brain }]
        });
        const pubs = {};
        const count = brain === 'alpha' ? 2 : 1;
        for (let i = 0; i < count; i++) {
            pubs['PUB-' + brain + '-' + i] = {
                id: 'PUB-' + brain + '-' + i, title: 't' + i, author: 'a', content: 'c', createdAt: i
            };
        }
        w('models/private/' + brain + '/state/forum-publications.json', {
            pubs, kind: 'vant-protocol-state', module: 'forum', savedAt: 1
        });
        const listings = [];
        if (brain === 'alpha') {
            listings.push({ id: 'alpha-public', type: 'skill', seller: 'seller-alpha', tags: ['tag-alpha'], supply: 1, trades: 0 });
            listings.push({ id: 'alpha-scoped', type: 'skill', seller: 'seller-alpha', tags: ['tag-scoped'], scope: { org: 'org-alpha' }, supply: 1, trades: 0 });
        } else {
            listings.push({ id: 'beta-public-1', type: 'skill', seller: 'seller-beta', tags: ['tag-beta'], supply: 1, trades: 0 });
            listings.push({ id: 'beta-public-2', type: 'code', seller: 'seller-beta', tags: ['tag-beta', 'code'], supply: 1, trades: 0 });
        }
        w('models/private/' + brain + '/state/market.json', {
            listings,
            bids: [{ id: brain + '-bid-0', listingId: listings[0].id }],
            trades: [],
            kind: 'vant-protocol-state', module: 'market', savedAt: 1
        });
        const budgets = {};
        budgets['agent-' + brain] = { spent: 1, limit: 10 };
        if (brain === 'alpha') budgets['agent-alpha-two'] = { spent: 2, limit: 20 };
        w('models/private/' + brain + '/orgchart/escrow.json', {
            budgets, holds: {}, approvals: {}, quotas: {}
        });
    }
}

function run() {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-stack-walk-'));
    try {
        seedTree(tree);
        fs.writeFileSync(path.join(tree, 'child.js'), CHILD);
        const res = spawnSync(process.execPath, [path.join(tree, 'child.js')], {
            cwd: tree,
            encoding: 'utf8',
            timeout: 60_000,
            killSignal: 'SIGKILL',
            env: Object.assign({}, process.env, {
                SW_ROOT: ROOT,
                VANT_BRAIN: '',
                VANT_BRAIN_QUIET: '1',
                VANT_GATE_QUIET: '1'
            })
        });
        assert(res.status === 0, 'child exited rc=' + res.status + (res.signal ? ' signal=' + res.signal : '')
            + '\n--- stdout\n' + (res.stdout || '') + '\n--- stderr\n' + (res.stderr || ''));
        const lines = String(res.stdout || '').split('\n').filter((l) => l.startsWith('SWJSON '));
        assert(lines.length === 1, 'child produced no verdict line:\n' + (res.stdout || '') + '\n' + (res.stderr || ''));
        return JSON.parse(lines[0].slice('SWJSON '.length));
    } finally {
        try { fs.rmSync(tree, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
}

console.log('\nOPEN GAP - STACK WALKS (teams/forum/market/escrow)\n');
const out = run();

check('teams stack orgs read each brain from its own store', () => {
    assert(out.stackInitial && out.stackInitial.join(',') === 'beta,alpha', 'bad initial stack: ' + JSON.stringify(out.stackInitial));
    assert(Array.isArray(out.orgs) && out.orgs.length === 2, 'expected two orgs: ' + JSON.stringify(out.orgs));
    const byBrain = Object.fromEntries(out.orgs.map((o) => [o.brain, o.id]));
    assert(byBrain.alpha === 'org-alpha' && byBrain.beta === 'org-beta', 'orgs misattributed: ' + JSON.stringify(byBrain));
    assert(out.orgAlpha && out.orgAlpha.id === 'org-alpha' && out.orgAlpha.brain === 'alpha',
        'getStackOrg alpha wrong: ' + JSON.stringify(out.orgAlpha));
    assert(out.orgMissing === null, 'unknown org should be null: ' + JSON.stringify(out.orgMissing));
});

check('teams stack teams, dept filter and hierarchy carry brain labels', () => {
    assert(Array.isArray(out.teams) && out.teams.length === 2, 'expected two teams: ' + JSON.stringify(out.teams));
    const byBrain = Object.fromEntries(out.teams.map((t) => [t.brain, t.id]));
    assert(byBrain.alpha === 'team-alpha' && byBrain.beta === 'team-beta', 'teams misattributed: ' + JSON.stringify(byBrain));
    assert(out.teamAlpha && out.teamAlpha.id === 'team-alpha' && out.teamAlpha.brain === 'alpha',
        'getStackTeam alpha wrong: ' + JSON.stringify(out.teamAlpha));
    assert(out.teamMissing === null, 'unknown team should be null');
    assert(Array.isArray(out.teamsFiltered) && out.teamsFiltered.length === 1
        && out.teamsFiltered[0].id === 'team-beta' && out.teamsFiltered[0].brain === 'beta',
        'dept filter wrong: ' + JSON.stringify(out.teamsFiltered));
    assert(out.hierarchy && out.hierarchy.source === 'stack'
        && out.hierarchy.orgs.length === 2 && out.hierarchy.teams.length === 2 && out.hierarchy.agents.length === 2,
        'hierarchy wrong: ' + JSON.stringify(out.hierarchy));
    assert(out.hierarchy.agents.some((a) => a.brain === 'alpha' && a.agentId === 'agent-alpha')
        && out.hierarchy.agents.some((a) => a.brain === 'beta' && a.agentId === 'agent-beta'),
        'hierarchy agents misattributed: ' + JSON.stringify(out.hierarchy.agents));
});

check('forum status reads each brain publication snapshot in its own context', () => {
    assert(out.forum && out.forum.source === 'stack', 'forum top-level shape changed');
    const a = out.forum.byBrain.alpha;
    const b = out.forum.byBrain.beta;
    assert(a && !a.error && b && !b.error, 'forum rows errored: ' + JSON.stringify(out.forum.byBrain));
    assert(a.publications === 2 && b.publications === 1,
        'publication counts collapsed to one brain: ' + JSON.stringify({ alpha: a.publications, beta: b.publications }));
    assert(Array.isArray(out.intersections), 'listStackIntersections must stay an array');
});

check('market stats read each brain snapshot (scoped listing hidden from visible)', () => {
    assert(out.market && out.market.source === 'stack', 'market top-level shape changed');
    const a = out.market.byBrain.alpha;
    const b = out.market.byBrain.beta;
    assert(a && !a.error && b && !b.error, 'market rows errored: ' + JSON.stringify(out.market.byBrain));
    assert(a.listings === 2 && a.visible === 1 && a.bids === 1,
        'alpha stats wrong: ' + JSON.stringify(a));
    assert(Array.isArray(a.types.skill) && a.types.skill.includes('alpha-public') && !a.types.skill.includes('alpha-scoped'),
        'alpha visible index leaked scoped listing: ' + JSON.stringify(a.types));
    assert(b.listings === 2 && b.visible === 2 && b.trades === 0,
        'beta stats wrong: ' + JSON.stringify(b));
    assert(b.types.skill && b.types.skill[0] === 'beta-public-1' && b.types.code && b.types.code[0] === 'beta-public-2',
        'beta type index wrong: ' + JSON.stringify(b.types));
});

check('escrow status reports each brain quota and persisted budget count', () => {
    assert(out.escrow && out.escrow.source === 'stack', 'escrow top-level shape changed');
    const a = out.escrow.byBrain.alpha;
    const b = out.escrow.byBrain.beta;
    assert(a && !a.error && b && !b.error, 'escrow rows still errored: ' + JSON.stringify(out.escrow.byBrain));
    assert(a.budget === 111 && a.used === 0 && a.enabled === true, 'alpha escrow row wrong: ' + JSON.stringify(a));
    assert(b.budget === 222 && b.used === 0 && b.enabled === true, 'beta escrow row wrong: ' + JSON.stringify(b));
    assert(a.budgets === 2 && b.budgets === 1,
        'escrow persisted budget counts collapsed: ' + JSON.stringify({ alpha: a.budgets, beta: b.budgets }));
});

check('reads leave the brain stack untouched', () => {
    assert(JSON.stringify(out.stackAfterReads) === JSON.stringify(['beta', 'alpha']),
        'stack changed after reads: ' + JSON.stringify(out.stackAfterReads));
});

check('a missing brain yields an error row and does not hide live rows', () => {
    for (const [name, row] of [['forum', out.ghostForum], ['market', out.ghostMarket], ['escrow', out.ghostEscrow]]) {
        assert(row && typeof row.error === 'string' && row.error.length > 0,
            name + ' ghost row missing error: ' + JSON.stringify(row));
    }
    assert(out.alphaWithGhost && out.alphaWithGhost.brain === 'alpha' && out.alphaWithGhost.id === 'org-alpha',
        'live brain lost after ghost entry: ' + JSON.stringify(out.alphaWithGhost));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
