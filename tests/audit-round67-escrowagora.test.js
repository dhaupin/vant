#!/usr/bin/env node
/**
 * Round 67, lane 1 - a refused debit and a refused push, both answered as
 * success.
 *
 * `lib/escrow.js` `afterExecute()`:
 *   1. it called `recordSpend()` and DISCARDED the answer, returning
 *      `{ recorded: true }` unconditionally. Measured: cost 5 against a limit
 *      of 0 -> `recordSpend` answers `{recorded:false, code:'E_BUDGET_EXCEEDED'}`
 *      and the row stays at spent 0, while `afterExecute` answers
 *      `{recorded:true}`. The post-execute hook is the pipeline's only report
 *      that the spend happened, so a refused debit read as a paid one.
 *   2. `_workspaceAdmitted()` wrapped the whole tenancy check in one
 *      try/catch and answered `true` on ANY throw, so a habitat module that
 *      was PRESENT but unusable (a broken load, a throwing `getShared()`)
 *      read exactly like "no tenancy in this install" and an unregistered
 *      workspace drew budget. Round 60's law: presence without a usable
 *      verdict is not absence.
 *
 * `lib/agora-sync.js` `push()` / `msgPush()` answered `{pushed:true}` whenever
 * `bus.send()` RESOLVED, carrying `ok:false` or `handlers:0` in the same
 * object - a refused or unhandled envelope read as a push that landed.
 *
 * Which pins are discriminating (fail on the pre-fix tree): T1, T3, T4, T7,
 * T8, T10. The controls are T2 (a legal spend still records), T5 (a genuinely
 * absent habitat keeps the bare-library posture), T6 (an unknown workspace in
 * a healthy install still refuses), T9 (an accepted push still reads pushed).
 *
 * Run: node tests/audit-round67-escrowagora.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  \u2713 ${name}`); }
        else { results.failed++; console.log(`  \u2717 ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  \u2717 ${name}: ${e.message}`); }
}

const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

// A child owns its require cache and its cwd; nothing here touches models/.
function runChild(body, { env = {} } = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r67-l1-'));
    const r = spawnSync(process.execPath, ['-e', body], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_BRAIN: '', VANT_TMP_ROOT: path.join(tmp, 'tmp-space'), VANT_GATE_QUIET: '1', ...env }
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
    const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
    return { status: r.status, out: r.stdout || '', err: r.stderr || '', json: m ? JSON.parse(m[1]) : null };
}

console.log('\n\ud83d\udd10 ESCROW AND AGORA GRADE THEIR OWN REFUSALS\n');

// ---- afterExecute: the spend verdict is the answer ------------------------
test('R67-L1-T1 afterExecute reports a REFUSED debit as refused', () => {
    const body = `
        const os = require('os'), fs = require('fs'), path = require('path');
        process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'r67-exec-')));
        const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
        const e = new escrow.Escrow({ defaultBudget: 0, persistBudgets: false });
        const out = e.afterExecute({ agentId: 'broke', operation: 'read', cost: 5, success: true });
        const row = e.getBudget('broke');
        console.log('RESULT ' + JSON.stringify({ out, row }));
    `;
    const r = runChild(body);
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 300));
    const { out, row } = r.json;
    if (out.recorded !== false) return bad('a refused debit read as recorded: ' + JSON.stringify(out));
    if (out.code !== 'E_BUDGET_EXCEEDED') return bad('no refusal code: ' + JSON.stringify(out));
    if (out.spend && out.spend.recorded !== false) return bad('spend answer not carried: ' + JSON.stringify(out.spend));
    if (row.spent !== 0) return bad('the row moved on a refused debit: ' + JSON.stringify(row));
    return ok();
});

test('R67-L1-T2 CONTROL: a legal debit still records (and says so)', () => {
    const body = `
        const os = require('os'), fs = require('fs'), path = require('path');
        process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'r67-exec-')));
        const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
        const e = new escrow.Escrow({ defaultBudget: 100, persistBudgets: false });
        const out = e.afterExecute({ agentId: 'buyer', operation: 'read', cost: 5, success: true });
        const row = e.getBudget('buyer');
        console.log('RESULT ' + JSON.stringify({ out, row }));
    `;
    const r = runChild(body);
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 300));
    if (r.json.out.recorded !== true) return bad('a legal debit read as refused: ' + JSON.stringify(r.json.out));
    if (r.json.row.spent !== 5) return bad('the row did not move: ' + JSON.stringify(r.json.row));
    return ok();
});

test('R67-L1-T3 afterExecute does not record a spend for a FAILED operation', () => {
    const body = `
        const os = require('os'), fs = require('fs'), path = require('path');
        process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'r67-exec-')));
        const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
        const e = new escrow.Escrow({ defaultBudget: 100, persistBudgets: false });
        const out = e.afterExecute({ agentId: 'buyer', operation: 'read', cost: 5, success: false });
        console.log('RESULT ' + JSON.stringify({ out, row: e.getBudget('buyer') }));
    `;
    const r = runChild(body);
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 300));
    if (r.json.out.recorded !== false) return bad('an unspent operation read as recorded: ' + JSON.stringify(r.json.out));
    if (r.json.out.reason !== 'not_successful') return bad('the reason was not named: ' + JSON.stringify(r.json.out));
    if (r.json.row.spent !== 0) return bad('a failed operation moved the row: ' + JSON.stringify(r.json.row));
    return ok();
});

// ---- workspace RLS admission: present-but-unusable must refuse ------------
const HABITAT_CHILD = (mode) => `
    const Module = require('module');
    const orig = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === './habitat') {
            ${mode === 'broken'
                ? "throw new SyntaxError('habitat module failed to load (pin)');"
                : "const e = new Error(\"Cannot find module './habitat'\"); e.code = 'MODULE_NOT_FOUND'; throw e;"}
        }
        return orig.apply(this, arguments);
    };
    const os = require('os'), fs = require('fs'), path = require('path');
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'r67-hab-')));
    const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
    const e = new escrow.Escrow({ persistBudgets: false });
    console.log('RESULT ' + JSON.stringify({
        can: e.canSpend('alice', 5, { workspace: 'never-registered' }),
        spend: e.recordSpend('alice', 5, { workspace: 'never-registered' })
    }));
`;

test('R67-L1-T4 an UNUSABLE habitat refuses the workspace draw (not "no tenancy")', () => {
    const r = runChild(HABITAT_CHILD('broken'));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.can.allowed !== false) return bad('a broken tenancy policy allowed the draw: ' + JSON.stringify(r.json.can));
    if (r.json.can.code !== 'E_ESCROW_RLS_UNAVAILABLE') return bad('the refusal named no policy code: ' + JSON.stringify(r.json.can));
    if (r.json.spend.recorded !== false) return bad('the spend landed without a policy: ' + JSON.stringify(r.json.spend));
    return ok();
});

test('R67-L1-T5 CONTROL: a genuinely ABSENT habitat keeps the bare-library posture', () => {
    const r = runChild(HABITAT_CHILD('absent'));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.can.allowed !== true) return bad('a bare library was refused: ' + JSON.stringify(r.json.can));
    if (r.json.spend.recorded !== true) return bad('a bare library could not spend: ' + JSON.stringify(r.json.spend));
    return ok();
});

test('R67-L1-T6 CONTROL: an unknown workspace in a healthy install still refuses', () => {
    const body = `
        const os = require('os'), fs = require('fs'), path = require('path');
        process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'r67-hab-')));
        const escrow = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
        const e = new escrow.Escrow({ persistBudgets: false });
        console.log('RESULT ' + JSON.stringify({
            can: e.canSpend('alice', 5, { workspace: 'never-registered' }),
            spend: e.recordSpend('alice', 5, { workspace: 'never-registered' })
        }));
    `;
    const r = runChild(body);
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.can.allowed !== false || r.json.can.reason !== 'unknown_workspace') return bad('unknown workspace allowed: ' + JSON.stringify(r.json.can));
    if (r.json.spend.recorded !== false) return bad('unknown workspace spent: ' + JSON.stringify(r.json.spend));
    return ok();
});

// ---- agora push: a resolved send is not a landed push ---------------------
const AGORA_CHILD = (sendResult) => `
    const path = require('path');
    const ROOT = ${JSON.stringify(ROOT)};
    const consensusPath = require.resolve(path.join(ROOT, 'lib', 'consensus'));
    require.cache[consensusPath] = { id: consensusPath, filename: consensusPath, loaded: true, exports: { exportTopic: (t) => ({ topic: t, votes: {} }) } };
    const msgPath = require.resolve(path.join(ROOT, 'lib', 'msg'));
    require.cache[msgPath] = { id: msgPath, filename: msgPath, loaded: true, exports: { exportSnapshot: () => ({ id: 'conv-1', messages: [] }) } };
    const sync = require(path.join(ROOT, 'lib', 'agora-sync'));
    const bus = {
        send: async () => (${JSON.stringify(sendResult)}),
        nodes: () => [],
        status: () => ({ name: 'stub' }),
        onDispatch: () => {}
    };
    (async () => {
        const out = {
            push: await sync.push(bus, 'peer-a', 'topic-1'),
            msg: await sync.msgPush(bus, 'peer-a', 'conv-1')
        };
        console.log('RESULT ' + JSON.stringify(out));
    })().catch((e) => { console.error('CHILD_FAIL ' + e.message); process.exit(1); });
`;

test('R67-L1-T7 a REFUSED envelope is not a push', () => {
    const r = runChild(AGORA_CHILD({ ok: false, handlers: 0 }));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.push.pushed !== false) return bad('a refused push read as pushed: ' + JSON.stringify(r.json.push));
    if (r.json.push.reason !== 'refused') return bad('the refusal was not named: ' + JSON.stringify(r.json.push));
    return ok();
});

test('R67-L1-T8 an UNHANDLED envelope is not a push', () => {
    const r = runChild(AGORA_CHILD({ ok: true, handlers: 0 }));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.push.pushed !== false) return bad('an unhandled push read as pushed: ' + JSON.stringify(r.json.push));
    if (r.json.push.reason !== 'not_handled') return bad('the drop was not named: ' + JSON.stringify(r.json.push));
    return ok();
});

test('R67-L1-T9 CONTROL: an accepted push still reads pushed', () => {
    const r = runChild(AGORA_CHILD({ ok: true, handlers: 1 }));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.push.pushed !== true) return bad('an accepted push read as refused: ' + JSON.stringify(r.json.push));
    if (r.json.msg.pushed !== true) return bad('an accepted msg push read as refused: ' + JSON.stringify(r.json.msg));
    return ok();
});

test('R67-L1-T10 a REFUSED msg envelope is not a push', () => {
    const r = runChild(AGORA_CHILD({ ok: false, handlers: 0 }));
    if (!r.json) return bad('child: ' + (r.err || r.out).slice(0, 400));
    if (r.json.msg.pushed !== false) return bad('a refused msg push read as pushed: ' + JSON.stringify(r.json.msg));
    if (r.json.msg.reason !== 'refused') return bad('the refusal was not named: ' + JSON.stringify(r.json.msg));
    return ok();
});

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
