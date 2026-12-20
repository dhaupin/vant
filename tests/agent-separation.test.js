#!/usr/bin/env node
/**
 * Separation-of-duties pins (T1006-VANT-3GZ7V).
 *
 * Adopted from mycelium's subagent governance: a proposer and an approver are
 * different agents, because an agent that does both is a rubber stamp. Vant
 * recorded `approvedBy` and never compared it with the agent that did the work,
 * so a worker could bless its own result and the receipt looked identical to a
 * delegator's.
 *
 *   S1  a worker approving its own completed work is refused E_SELF_SIGNOFF
 *       (DISCRIMINATING: pre-fix it answers approved:true)
 *   S2  a different actor approving the same work is allowed (control)
 *   S3  a worker rejecting its own work is refused too
 *   S4  an unattributed signer is allowed and the receipt says so (control)
 *   S5  a fabricated id still gets the stream's own "Work not found"
 *   S6  a descriptor declaring propose AND bless is refused
 *   S7  one class passes; silence is `undeclared`, not a violation
 *   S8  a YAML block list is parsed as a list (the `\s` regression)
 *   S9  the shipped roster is an honest zero census and the CLI exits 0
 *   S10 the work layer routes BOTH sign-off verbs through the verdict (shape)
 *
 * Run: node tests/agent-separation.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
require('./scratch-brain').scratchBrain('sep' + Date.now().toString(36));

const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
sandbox.defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canSpawn: true, canExecute: true
});

const agents = require(path.join(ROOT, 'lib', 'agents'));
const internal = require(path.join(ROOT, 'lib', 'agents', 'internal'));
const separation = require(path.join(ROOT, 'lib', 'agents', 'separation'));
const gate = require(path.join(ROOT, 'scripts', 'agent-separation.js'));

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; failures.push(name); console.log('  \u2717 ' + name + (detail ? ' :: ' + String(detail).slice(0, 300) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-sep-'));

console.log('\n\ud83e\udd1d SEPARATION OF DUTIES (T1006)\n');

(async () => {
    const spawned = agents.spawn({ name: 'sep-worker-' + Date.now().toString(36), role: 'pin', mcp: true });
    ok('S0 a worker can be spawned', spawned && spawned.id && !spawned.error, JSON.stringify(spawned));
    const workerId = spawned && spawned.id;

    const queued = await agents.delegateAsync(workerId, { operation: 'act', options: { station: 'mold' } });
    ok('S0b the work is queued', queued && queued.workId, JSON.stringify(queued));
    const workId = queued && queued.workId;
    await agents.pollWork(workerId);
    const done = await agents.completeWork(workId, { ok: true, station: 'mold' });
    ok('S0c the work is completed', done && !done.error, JSON.stringify(done));

    console.log('S1-S5: the runtime rule');

    internal.setCurrentAgentId(workerId);
    const selfApprove = await agents.approve(workId, { note: 'I approve my own work' });
    ok('S1 a worker may not approve its own work',
        selfApprove && selfApprove.code === 'E_SELF_SIGNOFF' && !selfApprove.approved,
        JSON.stringify(selfApprove));
    ok('S1b the refusal names the worker it refused',
        selfApprove && selfApprove.worker === workerId && selfApprove.signer === workerId,
        JSON.stringify(selfApprove));

    internal.setCurrentAgentId('agent_the_delegator');
    const delegatorApprove = await agents.approve(workId, { note: 'delegator sign-off' });
    ok('S2 a different actor may approve (control)',
        delegatorApprove && delegatorApprove.approved === true, JSON.stringify(delegatorApprove));

    // A second item for the reject half: the first is already approved.
    const queued2 = await agents.delegateAsync(workerId, { operation: 'act', options: { station: 'cure' } });
    await agents.pollWork(workerId);
    await agents.completeWork(queued2.workId, { ok: true });
    internal.setCurrentAgentId(workerId);
    const selfReject = await agents.reject(queued2.workId, 'not to spec');
    ok('S3 a worker may not reject its own work either',
        selfReject && selfReject.code === 'E_SELF_SIGNOFF' && !selfReject.rejected,
        JSON.stringify(selfReject));

    // A reviewer that is neither the worker nor the delegator may sign off:
    // the rule separates propose from bless, it does not lock the approver.
    internal.setCurrentAgentId('agent_third_party_reviewer');
    const reviewer = await agents.reject(queued2.workId, 'not to spec');
    ok('S4 a third-party reviewer may sign off (control)',
        reviewer && reviewer.rejected === true, JSON.stringify(reviewer));

    // An unattributed signer is allowed and REPORTED as unattributed, so the
    // receipt never pretends the check ran.
    const unattributed = separation.signOffVerdict({
        signerId: null, workItem: { stream: workerId }
    });
    ok('S4b an unattributed signer is allowed and says so (control)',
        unattributed.allowed === true && unattributed.attributed === false,
        JSON.stringify(unattributed));

    internal.setCurrentAgentId('agent_the_delegator');
    const missing = await agents.approve('w_never_existed_sep');
    ok('S5 a fabricated id still gets the stream refusal, not a second vocabulary',
        missing && missing.error && /Work not found/.test(String(missing.error)),
        JSON.stringify(missing));

    console.log('S6-S9: the roster gate');

    const both = separation.checkDescriptor({ name: 'stamp', duties: ['propose', 'bless'] });
    ok('S6 a descriptor that proposes and blesses is refused',
        both.allowed === false && both.code === 'E_SELF_BLESSING_AGENT', JSON.stringify(both));
    const one = separation.checkDescriptor({ name: 'scout', duties: ['write'] });
    const silent = separation.checkDescriptor({ name: 'quiet', duties: [] });
    ok('S7 one class passes and silence is undeclared, not a violation',
        one.allowed === true && one.undeclared === false && silent.allowed === true && silent.undeclared === true,
        JSON.stringify([one, silent]));
    const unknown = separation.checkDescriptor({ name: 'weird', duties: ['polish'] });
    ok('S7b an unknown duty word is not silently a class',
        unknown.allowed === true && unknown.classes.unknown.includes('polish'), JSON.stringify(unknown));

    const blockFile = path.join(TMP, 'block.md');
    fs.writeFileSync(blockFile, '---\nname: blocky\nduties:\n  - propose\n  - bless\n---\n# x\n');
    const blockDuties = gate.parseDuties(fs.readFileSync(blockFile, 'utf8'));
    ok('S8 a YAML block list is parsed as a list, not one inline string',
        JSON.stringify(blockDuties) === JSON.stringify(['propose', 'bless']), JSON.stringify(blockDuties));

    const dir = path.join(TMP, 'roster');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'scout.md'), '---\nname: scout\nduties: [propose]\n---\n# scout\n');
    fs.writeFileSync(path.join(dir, 'stamp.md'), '---\nname: stamp\nduties: [propose, bless]\n---\n# stamp\n');
    const census = gate.gradeDirectory(dir);
    ok('S9 the gate refuses the one bad descriptor and reads the good one',
        census.checked === 2 && census.results.filter((r) => !r.allowed).length === 1,
        JSON.stringify(census));
    let exit = -1;
    try {
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'agent-separation.js'), dir], { encoding: 'utf8', timeout: 60000 });
        exit = 0;
    } catch (e) { exit = e.status; }
    ok('S9b the CLI exits 1 on a finding', exit === 1, 'exit=' + exit);
    let shippedExit = -1;
    let shippedOut = '';
    try {
        shippedOut = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'agent-separation.js')], { encoding: 'utf8', timeout: 60000 });
        shippedExit = 0;
    } catch (e) { shippedExit = e.status; shippedOut = String(e.stdout || ''); }
    ok('S9c the shipped roster is an honest census and passes',
        shippedExit === 0 && /SEPARATION: PASS \(\d+ descriptor\(s\)/.test(shippedOut), shippedOut.trim());

    console.log('S10: the wiring is a shape, not a count');

    const workSource = fs.readFileSync(path.join(ROOT, 'lib', 'agents', 'work.js'), 'utf8');
    const approveBody = /async function approve\([\s\S]*?\n}/.exec(workSource);
    const rejectBody = /async function reject\([\s\S]*?\n}/.exec(workSource);
    ok('S10 approve() and reject() both consult the separation verdict',
        !!(approveBody && /_separationRefusal\(workId\)/.test(approveBody[0])) &&
        !!(rejectBody && /_separationRefusal\(workId\)/.test(rejectBody[0])),
        JSON.stringify({ approve: !!(approveBody && /_separationRefusal/.test(approveBody[0])), reject: !!(rejectBody && /_separationRefusal/.test(rejectBody[0])) }));

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* temp */ }
    console.log(`\nRESULTS: ${pass} passed, ${fail} failed`);
    if (fail > 0) {
        console.error('failed: ' + failures.join(', '));
        process.exit(1);
    }
})().catch((e) => {
    console.error('FATAL: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
