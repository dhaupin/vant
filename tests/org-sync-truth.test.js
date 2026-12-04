#!/usr/bin/env node
/**
 * Org-sync replica truthfulness (finding, 2026-12-04)
 * ===================================================
 * lib/org-sync.js hydrated its replica with `_replica.hydrated = true` set
 * BEFORE the state read, and a read denial (state-store.hydrate throws
 * E_STATE_READ under a read-denying sandbox) was swallowed into an empty
 * replica for the whole process lifetime. Every other module that made that
 * mistake fails closed on reads, so the harm was bounded - here it is not:
 *
 *   the replica is a GENERATION-ORDERED cache whose whole job is that a newer
 *   steward model replaces an older one ("revocation propagates via the newer
 *   generation"). With the read denied we hold generation 0, so ANY arriving
 *   push looks newer. Adopting one overwrites the on-disk replica with an
 *   older model - the member resolves an agent the steward already revoked
 *   back INTO the group scope, and the newer truth is gone from disk.
 *
 * Two more truthfulness defects in the same path:
 *
 *   - `_persistReplicaIfDirty()` cleared `dirty` even when state-store's
 *     persist answered false, so a failed write left the adoption in memory
 *     only with a clean flag: a restart silently rolled the member back.
 *   - `_replacement()` capped collections (500 entities / 1000 assignments)
 *     with no signal, so a member of a larger group resolved only the prefix
 *     and denied everyone past it with nothing to diagnose.
 *
 * The pins, each in a real child (this is a PROCESS-LIFETIME bug):
 *
 *   T1 COLD DENIAL: an unreadable replica reports readable:false with a
 *      reason, the provider refuses NAMING unreadability (not "no replica"),
 *      an arriving newer-looking push is REFUSED, the on-disk replica is
 *      byte-identical, and unblocking the read HEALS the process to the real
 *      generation.
 *   T2 THE PERSIST SEAM: a readable replica adopts a newer model, a failed
 *      write leaves the file untouched and the flag dirty, and the next
 *      successful write carries the newest content.
 *   T3 TRUNCATION IS NAMED: 1001 assignments report truncated:true with the
 *      cap applied, instead of dropping silently.
 *   T4 HEALTHY CONTROL: equal generations are still ignored and a newer one is
 *      adopted AND persisted - the fix must not over-tighten the normal path.
 *
 * Self-reporting: exit 1 on any failed pin. Runs in its own scratch brain.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('rb-orgsync-truth');
const { brainPath } = require('./brain-path');

const STATE_FILE = path.join(brainPath('state'), 'org-sync.json');

const results = { passed: 0, failed: 0 };
const failures = [];

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        results.failed++;
        failures.push({ name, error: e.message });
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

/** Run a child against THIS tree and this scratch brain. */
function run(src) {
    const r = spawnSync(process.execPath, ['-e', src], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env }
    });
    return { out: r.stdout || '', err: r.stderr || '', status: r.status };
}

function lastJson(out) {
    const line = String(out).split('\n').reverse().find((l) => l.trim().startsWith('{'));
    if (!line) return null;
    try { return JSON.parse(line); } catch (e) { return null; }
}

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return null; }
}

/** A kind-marked replica as the module itself writes it. */
function seedReplica(generation, assignmentCount = 2) {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const assignments = [];
    for (let i = 0; i < assignmentCount; i++) {
        assignments.push({ agentId: 'beta-' + i, org: 'org_grp1', dept: 'dept_grp1', team: 'team_grp1', role: 'role_grp1', assigned: 1 });
    }
    const doc = {
        kind: 'vant-protocol-state', module: 'org-sync',
        generation, steward: 'group-steward',
        orgs: [{ id: 'org_grp1', name: 'acme-group' }],
        depts: [{ id: 'dept_grp1', name: 'group-ops', org: 'org_grp1' }],
        teams: [{ id: 'team_grp1', name: 'group-chain', dept: 'dept_grp1' }],
        roles: [{ id: 'role_grp1', name: 'member', team: 'team_grp1' }],
        assignments,
        savedAt: 1
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(doc, null, 2));
    return doc;
}

function buildModel(generation, assignmentCount = 2) {
    const assignments = [];
    for (let i = 0; i < assignmentCount; i++) {
        assignments.push({ agentId: 'gamma-' + i, org: 'org_grp1', dept: 'dept_grp1', team: 'team_grp1', role: 'role_grp1', assigned: 1 });
    }
    return {
        generation, steward: 'group-steward',
        orgs: [{ id: 'org_grp1', name: 'acme-group' }],
        depts: [{ id: 'dept_grp1', name: 'group-ops', org: 'org_grp1' }],
        teams: [{ id: 'team_grp1', name: 'group-chain', dept: 'dept_grp1' }],
        roles: [{ id: 'role_grp1', name: 'member', team: 'team_grp1' }],
        assignments
    };
}

/** The shared child prelude: this tree, a fake bus (no crew-bus, no sockets),
 *  and an org module instance of its own. */
function child(body) {
    return `
const path = require('path');
const ROOT = ${JSON.stringify(ROOT)};
const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
sandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: false, canTrade: false, canSpawn: false });
const org = require(path.join(ROOT, 'lib', 'org-sync'));
const handlers = new Map();
const bus = {
    onDispatch: (t, h) => handlers.set(t, h),
    nodes: () => [{ name: 'group-steward' }],
    status: () => ({ name: 'beta-node' }),
    send: async () => ({ ok: true })
};
org.install(bus);
function push(model) { handlers.get('org.replicate')({ from: 'group-steward', payload: { model } }); }
function done(o) { console.log(JSON.stringify(o)); }
${body}
`;
}

console.log('\n🧬 ORG-SYNC REPLICA TRUTH\n');

// ── T1 cold denial ───────────────────────────────────────────────────────
test('T1 an unreadable replica refuses, does not adopt a downgrade, and heals', () => {
    seedReplica(999999, 2);
    const before = fs.readFileSync(STATE_FILE, 'utf8');
    const r = run(child(`
sandbox.setCapabilities({ canRead: false });
const status = org.replicaStatus();
org.setProvider();
let providerErr = null;
try { org.provider()('team:team_grp1'); } catch (e) { providerErr = e.message; }
push(${JSON.stringify(buildModel(5))});
const afterPush = org.replicaStatus();
sandbox.setCapabilities({ canRead: true });
const healed = org.replicaStatus();
done({ status, providerErr, afterPush, healed });
`));
    const j = lastJson(r.out);
    assert(j, 'child produced no verdict (exit ' + r.status + '): ' + (r.err || r.out).slice(-300));
    assert(j.status.readable === false, 'a denied read reported readable:true: ' + JSON.stringify(j.status));
    assert(j.status.generation === 0, 'a denied read reported a generation: ' + JSON.stringify(j.status));
    assert(j.status.reason && /unreadable|denied|E_STATE/i.test(j.status.reason), 'the denial was not named: ' + JSON.stringify(j.status.reason));
    assert(j.providerErr && /unreadable/i.test(j.providerErr), 'the provider did not name unreadability: ' + j.providerErr);
    assert(j.afterPush.generation === 0, 'an arriving push was adopted over a DENIED replica: ' + JSON.stringify(j.afterPush));
    assert(fs.readFileSync(STATE_FILE, 'utf8') === before, 'the on-disk replica was overwritten while unreadable');
    assert(j.healed.readable === true && j.healed.generation === 999999,
        'unblocking the read did not heal the process: ' + JSON.stringify(j.healed));
});

// ── T2 the persist seam ──────────────────────────────────────────────────
test('T2 a failed write keeps the replica dirty, and the file untouched', () => {
    seedReplica(999999, 2);
    const r = run(child(`
sandbox.setCapabilities({ canRead: true, canWrite: true });
const hydrated = org.replicaStatus();
sandbox.setCapabilities({ canWrite: false });
push(${JSON.stringify(buildModel(1000000))});
const adopted = org.replicaStatus();
const afterFailedWrite = require('fs').readFileSync(${JSON.stringify(STATE_FILE)}, 'utf8');
sandbox.setCapabilities({ canWrite: true });
push(${JSON.stringify(buildModel(1000001))});
const final = org.replicaStatus();
done({ hydrated, adopted, afterFailedWrite, final });
`));
    const j = lastJson(r.out);
    assert(j, 'child produced no verdict (exit ' + r.status + '): ' + (r.err || r.out).slice(-300));
    // `readable !== false` (not `=== true`): the control must fail on BEHAVIOUR,
    // not on the absence of a field the fix introduced.
    assert(j.hydrated.readable !== false && j.hydrated.generation === 999999, 'healthy hydrate broken: ' + JSON.stringify(j.hydrated));
    assert(j.adopted.generation === 1000000, 'the readable replica did not adopt the newer model: ' + JSON.stringify(j.adopted));
    // The divergence itself: memory adopted, the write failed, and the status
    // must not claim durability it does not have.
    assert(j.adopted.durable === false, 'a failed write did not mark the replica non-durable: ' + JSON.stringify(j.adopted));
    const onDisk = JSON.parse(j.afterFailedWrite);
    assert(onDisk.generation === 999999, 'a FAILED write still replaced the on-disk replica: ' + onDisk.generation);
    assert(j.final.generation === 1000001, 'the next push did not adopt: ' + JSON.stringify(j.final));
    assert(j.final.durable === true, 'the recovered write still reported durable:false: ' + JSON.stringify(j.final));
    const persisted = readState();
    assert(persisted && persisted.generation === 1000001,
        'the recovered write did not carry the newest content: ' + (persisted && persisted.generation));
});

// ── T3 truncation is named ───────────────────────────────────────────────
test('T3 a model past the cap reports truncated:true instead of dropping silently', () => {
    seedReplica(999999, 2);
    const r = run(child(`
push(${JSON.stringify(buildModel(1500000, 1001))});
done({ status: org.replicaStatus() });
`));
    const j = lastJson(r.out);
    assert(j, 'child produced no verdict (exit ' + r.status + '): ' + (r.err || r.out).slice(-300));
    assert(j.status.truncated === true, 'the cap dropped records without saying so: ' + JSON.stringify(j.status));
    assert(j.status.assignments === 1000, 'the cap is no longer applied: ' + JSON.stringify(j.status));
});

// ── T4 healthy control (no over-tightening) ──────────────────────────────
test('T4 control: equal generations are ignored and a newer one is adopted AND persisted', () => {
    seedReplica(999999, 2);
    const r = run(child(`
const first = org.replicaStatus();
push(${JSON.stringify(buildModel(999999))});
const equal = org.replicaStatus();
push(${JSON.stringify(buildModel(2000000, 3))});
const newer = org.replicaStatus();
done({ first, equal, newer });
`));
    const j = lastJson(r.out);
    assert(j, 'child produced no verdict (exit ' + r.status + '): ' + (r.err || r.out).slice(-300));
    assert(j.first.generation === 999999 && j.first.readable !== false, 'a healthy replica did not load: ' + JSON.stringify(j.first));
    assert(j.first.truncated !== true, 'a small model claimed truncation: ' + JSON.stringify(j.first));
    assert(j.equal.generation === 999999, 'an equal generation was adopted: ' + JSON.stringify(j.equal));
    assert(j.newer.generation === 2000000 && j.newer.assignments === 3, 'a newer generation was not adopted: ' + JSON.stringify(j.newer));
    const persisted = readState();
    assert(persisted && persisted.generation === 2000000 && persisted.assignments.length === 3,
        'the adopted model was not persisted: ' + JSON.stringify(persisted && persisted.generation));
});

try { fs.rmSync(STATE_FILE, { force: true }); } catch (e) { /* best effort */ }

console.log('\n=== org-sync replica truth: ' + results.passed + ' passed, ' + results.failed + ' failed ===\n');
if (failures.length) for (const f of failures) console.log('  FAILED: ' + f.name + ' -> ' + f.error);
process.exit(results.failed > 0 ? 1 : 0);
