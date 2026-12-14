#!/usr/bin/env node
/**
 * Agent isolation at the storage seam (lib/agent-isolation.js, vant#587)
 *
 * The issue's law: a crew agent is a separate principal, so a tool that reads
 * `models/private/**` must not read another agent's brain. Shared state is an
 * explicit, dated, audited grant. The human seat (`default`, no agent id) owns
 * every brain - that is the documented boundary, not a hole.
 *
 *   P1  behavioural - a caller reads its OWN brain directory
 *   P2  behavioural - a cross-agent private read is REFUSED, typed
 *                     (E_AGENT_ISOLATED) and audited (agents:isolated)
 *   P3  behavioural - `agents.share` opens exactly that brain, the grant is
 *                     audited (agents:share:grant) and survives a reload
 *   P4  behavioural - revoking the grant refuses the read again
 *   P5  behavioural - the operator seat (no VANT_AGENT_ID) still reads every
 *                     brain (control: isolation is between agents)
 *   P6  behavioural - the WRITE and DELETE halves are refused too, and the
 *                     target bytes are untouched
 *   P7  behavioural - BrainStorage rooted at another brain refuses as well
 *   P8  behavioural - an expired grant does not authorise
 *   P9  shape guard - the facade exposes share/unshare/shares
 *   P10 docs       - the threat model names the rule and the module
 *
 * Run: node tests/agent-isolation.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain').scratchBrain('agent-iso-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });
const iso = require(path.join(ROOT, 'lib', 'agent-isolation'));
const { FileStorage } = require(path.join(ROOT, 'lib', 'storage', 'file'));
const { BrainStorage } = require(path.join(ROOT, 'lib', 'storage', 'brain'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const agents = require(path.join(ROOT, 'lib', 'agents'));

const OWNER = 'agent-b';
const CALLER = 'agent-a';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-agent-iso-'));
const MODELS = path.join(TMP, 'models');
for (const b of [OWNER, CALLER]) fs.mkdirSync(path.join(MODELS, 'private', b), { recursive: true });
fs.writeFileSync(path.join(MODELS, 'private', OWNER, 'identity.md'), 'OWNER-SECRET');
fs.writeFileSync(path.join(MODELS, 'private', CALLER, 'identity.md'), 'CALLER-PRIVATE');

let passed = 0;
let failed = 0;
function check(name, ok, err) {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}: ${err === undefined ? 'assertion failed' : err}`); }
}
function throwsCode(fn, code) {
    try { fn(); return { threw: false }; }
    catch (e) { return { threw: true, code: e.code, message: e.message }; }
}
function auditRows(action) {
    const ledger = audit.getLedger();
    const entries = (ledger && Array.isArray(ledger.entries)) ? ledger.entries : [];
    return entries.filter((e) => e && e.action === action);
}

function asCaller(fn) {
    process.env.VANT_AGENT_ID = CALLER;
    iso.reload();
    try { return fn(); } finally { delete process.env.VANT_AGENT_ID; }
}

const store = new FileStorage({ basePath: TMP });
const ownerRel = `models/private/${OWNER}/identity.md`;
const ownRel = `models/private/${CALLER}/identity.md`;

console.log('\n🔒 AGENT ISOLATION (vant#587)\n');

// ---- P1: own brain is reachable ------------------------------------------
{
    const r = asCaller(() => store.read(ownRel));
    check('P1 a caller reads its OWN private brain', r === 'CALLER-PRIVATE', r);
}

// ---- P2: cross-agent read refused, typed, audited ------------------------
{
    const before = auditRows('agents:isolated').length;
    const r = asCaller(() => throwsCode(() => store.read(ownerRel), 'E_AGENT_ISOLATED'));
    check('P2 a cross-agent private read is refused', r.threw === true, JSON.stringify(r));
    check('P2 the refusal is typed E_AGENT_ISOLATED', r.code === 'E_AGENT_ISOLATED', r.code);
    const after = auditRows('agents:isolated');
    check('P2 the refusal is audited', after.length === before + 1, `${before} -> ${after.length}`);
    const last = after[after.length - 1] || {};
    const data = last.data || last;
    check('P2 the audit row names caller, brain and operation',
        data.principal === CALLER && data.brain === OWNER && data.op === 'read',
        JSON.stringify(data).slice(0, 160));
}

// ---- P3: an explicit share opens it, audited, persisted ------------------
{
    const grantsBefore = auditRows('agents:share:grant').length;
    const g = agents.share(OWNER, CALLER, { reason: 'test pin' });
    check('P3 agents.share records the grant', g && g.owner === OWNER && g.grantee === CALLER, JSON.stringify(g));
    check('P3 the grant is audited', auditRows('agents:share:grant').length === grantsBefore + 1);
    const r = asCaller(() => store.read(ownerRel));
    check('P3 the shared brain is readable by the grantee', r === 'OWNER-SECRET', r);
    const reloaded = iso.reload();
    check('P3 the grant survives a reload (persisted)',
        reloaded.shares >= 1 && iso.shareFor(OWNER, CALLER) !== null,
        JSON.stringify(reloaded));
    const listed = agents.shares(OWNER);
    check('P3 agents.shares lists it', Array.isArray(listed) && listed.some((s) => s.grantee === CALLER), JSON.stringify(listed));
}

// ---- P4: revoke closes it ------------------------------------------------
{
    const r0 = agents.unshare(OWNER, CALLER);
    check('P4 revoke removes the grant', r0 && r0.removed === 1, JSON.stringify(r0));
    const r = asCaller(() => throwsCode(() => store.read(ownerRel), 'E_AGENT_ISOLATED'));
    check('P4 the read is refused again after revoke', r.code === 'E_AGENT_ISOLATED', JSON.stringify(r));
}

// ---- P5: the operator seat owns every brain ------------------------------
{
    delete process.env.VANT_AGENT_ID;
    iso.reload();
    const r = store.read(ownerRel);
    check('P5 the operator seat (no agent id) reads every brain', r === 'OWNER-SECRET', r);
}

// ---- P6: write and delete are refused, target untouched ------------------
{
    const before = fs.readFileSync(path.join(MODELS, 'private', OWNER, 'identity.md'), 'utf8');
    const w = asCaller(() => throwsCode(() => store.write(ownerRel, 'POISONED'), 'E_AGENT_ISOLATED'));
    const d = asCaller(() => throwsCode(() => store.delete(ownerRel), 'E_AGENT_ISOLATED'));
    const after = fs.readFileSync(path.join(MODELS, 'private', OWNER, 'identity.md'), 'utf8');
    check('P6 a cross-agent write is refused', w.code === 'E_AGENT_ISOLATED', JSON.stringify(w));
    check('P6 a cross-agent delete is refused', d.code === 'E_AGENT_ISOLATED', JSON.stringify(d));
    check('P6 the owner bytes are untouched', after === before, after);
}

// ---- P7: BrainStorage rooted at another brain refuses --------------------
{
    const bs = new BrainStorage({ basePath: path.join(MODELS, 'private', OWNER) });
    const r = asCaller(() => throwsCode(() => bs.get('state', 'isolation-probe.md'), 'E_AGENT_ISOLATED'));
    check('P7 BrainStorage over another brain is refused', r.code === 'E_AGENT_ISOLATED', JSON.stringify(r));
}

// ---- P8: an expired grant does not authorise ----------------------------
{
    iso.grant(OWNER, CALLER, { ttlMs: 1 });
    const wait = Date.now() + 5;
    while (Date.now() < wait) { /* 5 ms */ }
    const r = asCaller(() => throwsCode(() => store.read(ownerRel), 'E_AGENT_ISOLATED'));
    check('P8 an expired grant does not authorise', r.code === 'E_AGENT_ISOLATED', JSON.stringify(r));
    iso.revoke(OWNER, CALLER);
}

// ---- P9: the facade surface ---------------------------------------------
{
    check('P9 the facade exposes share/unshare/shares',
        typeof agents.share === 'function' && typeof agents.unshare === 'function' && typeof agents.shares === 'function');
}

// ---- P10: the rule is documented ----------------------------------------
{
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'security', 'threat-model.md'), 'utf8');
    check('P10 the threat model names the rule and the module',
        /agent isolation/i.test(doc) && doc.includes('lib/agent-isolation.js'));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n=== agent isolation (vant#587): ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
