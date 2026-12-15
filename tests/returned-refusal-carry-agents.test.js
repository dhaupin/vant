#!/usr/bin/env node
/**
 * (round 120) RETURNED REFUSALS IN THE AGENT / LIFECYCLE LAYER KEEP THEIR CODE.
 *
 * The round 120 triage found returned `{ error }` refusals with no `code` in
 * the agent crew, runtime lifecycle, skills, pipeline and recursion/context
 * layers. Each one is a refusal of the whole call (not a degraded success), so
 * a client cannot classify it. Each pin checks:
 *   - the returned `code` is the table's code,
 *   - `errors.httpStatusFor({ code })` answers the expected status,
 *   - `statusForResult(result).status` answers the same status,
 *   - the old error text is unchanged.
 *
 * PINS:
 *   A1  agents.spawn roster cap -> E_QUOTA (429 hard cap, no wait); CONTROL:
 *       the spawns below the cap succeed.
 *   A2  agents.pause/resume missing -> NOT_FOUND (404); resume not paused ->
 *       CONFLICT (409); CONTROL: pause + resume succeed.
 *   A3  work bookkeeping (delegate, delegateAsync, setDeadline, retry,
 *       escalate, setPriority) on a missing agent/work -> NOT_FOUND (404);
 *       retry past maxRetries -> CONFLICT (409).
 *   V1  vant lifecycle: sleep/wake/dream before init, second init, startFull,
 *       startHeadless and shutdown from sleeping -> CONFLICT (409); CONTROL:
 *       init then sleep then force shutdown reaches stopped.
 *   S1  skills.register duplicate -> CONFLICT (409); unregister missing ->
 *       NOT_FOUND (404); CONTROL: register + unregister succeed.
 *   P1  pipeline.runtimeRun 'Not running' -> CONFLICT (409); each layer denial
 *       carries its code: sudo SUDO_DENIED (401), sandbox CAPABILITY_NOT_ALLOWED
 *       (403), qos RATE_LIMIT_EXCEEDED (429), escrow ESCROW_DENIED (429), legal
 *       PERMISSION_DENIED (403); initLayers while running -> CONFLICT (409);
 *       a thrown coded error keeps its code, a code-less one -> INTERNAL_ERROR
 *       (500). CONTROL: all-allow runtimeRun succeeds.
 *   R1  recursion: depth ceiling -> E_QUOTA (429); qos rate refusal ->
 *       RATE_LIMIT_EXCEEDED (429); capability denial -> CAPABILITY_NOT_ALLOWED
 *       (403); CONTROL: first check is allowed.
 *   X1  context.build rate refusal -> RATE_LIMIT_EXCEEDED (429); 'Brain not
 *       loaded' (build + buildBrain) -> BRAIN_LOAD_FAIL (500).
 *
 * Run: node tests/returned-refusal-carry-agents.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r120-refusals-agents-' + Date.now().toString(36));

process.env.VANT_GATE_QUIET = '1';
process.env.VANT_AGENTS_MAX = '3';
process.env.VANT_AGENTS_SPAWN_RATE = '50';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const lib = (name) => path.join(ROOT, 'lib', name);

const sandbox = require(lib('sandbox'));
const ALLOW = { canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true, canExecute: true };
sandbox.defaultSandbox.setCapabilities(ALLOW);

const errors = require(lib('error'));
const { statusForResult } = require(lib('status-result'));
const agents = require(lib('agents'));
const internal = require(lib('agents/internal'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function pinRefusal(result, code, status, text) {
    assert.ok(result && typeof result === 'object', 'not an object: ' + JSON.stringify(result));
    assert.strictEqual(result.code, code, 'code: expected ' + code + ', got ' + JSON.stringify(result.code));
    assert.strictEqual(errors.httpStatusFor({ code }), status, 'table status for ' + code);
    assert.strictEqual(statusForResult(result).status, status,
        'statusForResult: ' + JSON.stringify(statusForResult(result)));
    assert.strictEqual(statusForResult(result).refusal, true, 'not classified as a refusal');
    if (text) {
        assert.ok(String(result.error).includes(text),
            'old error text changed: ' + JSON.stringify(result.error) + ' lacks ' + JSON.stringify(text));
    }
}

(async () => {
    console.log('\nReturned-refusal carry: agents / lifecycle / pipeline / recursion / context\n');

    // ---------------------------------------------------------------- V1 ---
    // V1 runs BEFORE any agents.spawn: spawn() fires a background
    // runtime.init() (lib/agents/core.js), which would leave the runtime
    // 'starting' before this lifecycle pin drives init itself.
    await test('V1 vant lifecycle refusals carry CONFLICT 409; init -> sleep -> force shutdown control', async () => {
        const vant = require(lib('vant'));
        pinRefusal(await vant.sleep({ debug: false }), 'CONFLICT', 409, 'Cannot sleep - not running');
        pinRefusal(await vant.wake({ debug: false }), 'CONFLICT', 409, 'Cannot wake - not sleeping');
        pinRefusal(await vant.dream({ debug: false }), 'CONFLICT', 409, 'Cannot dream - not running');
        const init = await vant.init({ debug: false });
        assert.strictEqual(vant.getState().status, 'running', 'CONTROL init status: ' + JSON.stringify(init).slice(0, 80));
        pinRefusal(await vant.init({ debug: false }), 'CONFLICT', 409, 'Already running');
        pinRefusal(await vant.startFull({ debug: false }), 'CONFLICT', 409, 'Already running');
        pinRefusal(await vant.startHeadless({ debug: false }), 'CONFLICT', 409, 'Already running');
        const slept = await vant.sleep({ debug: false });
        assert.strictEqual(slept.slept, true, 'CONTROL sleep: ' + JSON.stringify(slept));
        pinRefusal(await vant.shutdown({ debug: false }), 'CONFLICT', 409, 'Cannot shutdown in state: sleeping');
        await vant.shutdown({ debug: false, force: true });
        assert.strictEqual(vant.getState().status, 'stopped', 'CONTROL force shutdown did not stop');
    });

    // ---------------------------------------------------------------- A1 ---
    let spawned = [];
    await test('A1 agents.spawn roster cap -> E_QUOTA 429 (hard cap, no retry hint)', async () => {
        for (let i = 0; i < 3; i++) {
            const r = agents.spawn({ name: 'r120-a1-' + i });
            assert.ok(r.id, 'spawn below the cap failed: ' + JSON.stringify(r));
            spawned.push(r.id);
        }
        const over = agents.spawn({ name: 'r120-a1-over' });
        pinRefusal(over, 'E_QUOTA', 429, 'Agent quota reached (max 3)');
        assert.strictEqual(over.retryAfterSeconds, undefined, 'a hard cap must not carry a wait');
    });

    // ---------------------------------------------------------------- A2 ---
    await test('A2 agents pause/resume missing -> NOT_FOUND 404; resume not paused -> CONFLICT 409', async () => {
        pinRefusal(await agents.pause('agent_missing_r120'), 'NOT_FOUND', 404, 'Agent not found');
        pinRefusal(await agents.resume('agent_missing_r120'), 'NOT_FOUND', 404, 'Agent not found');
        const id = spawned[0];
        const p = await agents.pause(id);
        assert.strictEqual(p.paused, true, 'CONTROL pause: ' + JSON.stringify(p));
        const r = await agents.resume(id);
        assert.strictEqual(r.resumed, true, 'CONTROL resume: ' + JSON.stringify(r));
        pinRefusal(await agents.resume(id), 'CONFLICT', 409, 'Agent not paused');
    });

    // ---------------------------------------------------------------- A3 ---
    await test('A3 work bookkeeping missing -> NOT_FOUND 404; max retries -> CONFLICT 409', async () => {
        const missingAgent = 'agent_missing_r120';
        pinRefusal(await agents.delegate(missingAgent, { operation: 'noop' }), 'NOT_FOUND', 404, 'Agent not found');
        pinRefusal(await agents.delegateAsync(missingAgent, { operation: 'noop' }), 'NOT_FOUND', 404, 'Agent not found');
        pinRefusal(agents.setDeadline('work_missing_r120', 60000), 'NOT_FOUND', 404, 'Work not found');
        pinRefusal(agents.setPriority('work_missing_r120', 5), 'NOT_FOUND', 404, 'Work not found');
        pinRefusal(await agents.retry('work_missing_r120'), 'NOT_FOUND', 404, 'Work not found');
        pinRefusal(await agents.escalate('work_missing_r120', 'pin'), 'NOT_FOUND', 404, 'Work not found');
        internal._workItems.set('r120-wi', { agentId: 'x', task: {}, retries: 3 });
        try {
            pinRefusal(await agents.retry('r120-wi', { maxRetries: 3, delay: 10 }), 'CONFLICT', 409, 'Max retries exceeded');
        } finally {
            internal._workItems.delete('r120-wi');
        }
    });

    // ---------------------------------------------------------------- S1 ---
    await test('S1 skills duplicate -> CONFLICT 409; missing -> NOT_FOUND 404; register/unregister control', async () => {
        const skills = require(lib('skills'));
        const reg = await skills.register({ name: 'r120-skill', type: 'native', triggers: ['r120'] });
        assert.strictEqual(reg.registered, true, 'CONTROL register: ' + JSON.stringify(reg));
        pinRefusal(await skills.register({ name: 'r120-skill', type: 'native' }), 'CONFLICT', 409, 'Skill already exists: r120-skill');
        pinRefusal(await skills.unregister('r120-no-such-skill'), 'NOT_FOUND', 404, 'Skill not found: r120-no-such-skill');
        const un = await skills.unregister('r120-skill');
        assert.strictEqual(un.unregistered, true, 'CONTROL unregister: ' + JSON.stringify(un));
    });

    // ---------------------------------------------------------------- P1 ---
    await test('P1 pipeline.runtimeRun refusals carry table codes; initLayers while running -> CONFLICT 409', async () => {
        const pipeline = require(lib('pipeline'));
        const sudo = require(lib('sudo'));
        const qos = require(lib('qos'));
        const escrow = require(lib('escrow'));
        const legal = require(lib('legal'));
        const orig = {
            sudoInit: sudo.init, sudoCan: sudo.can,
            sandboxInit: sandbox.init, sandboxCan: sandbox.can,
            qosCheck: qos.check,
            escrowCan: escrow.can,
            legalGate: legal.checkGate
        };
        const restore = () => {
            sudo.init = orig.sudoInit; sudo.can = orig.sudoCan;
            sandbox.init = orig.sandboxInit; sandbox.can = orig.sandboxCan;
            qos.check = orig.qosCheck;
            escrow.can = orig.escrowCan;
            legal.checkGate = orig.legalGate;
        };
        try {
            pinRefusal(await pipeline.runtimeRun('op-stopped'), 'CONFLICT', 409, 'Not running');

            sudo.init = async () => {};
            sandbox.init = async () => {};
            sudo.can = () => true;
            sandbox.can = () => true;
            qos.check = async () => true;
            escrow.can = () => true;
            legal.checkGate = () => true;

            const cfg = {
                getFlag: (k) => ({
                    sudo: true, sandbox: true, format: true, qos: true, escrow: true,
                    audit: false, legal: true, mcp: false, brain: false, consensus: false
                }[k] === true),
                get: () => undefined
            };
            const started = await pipeline.initLayers({ config: cfg });
            assert.strictEqual(started.started, true, 'CONTROL layers did not start: ' + JSON.stringify(started));
            assert.strictEqual(started.status, 'running', 'CONTROL status');

            const ok = await pipeline.runtimeRun('op-allowed');
            assert.strictEqual(ok.success, true, 'CONTROL runtimeRun all-allow: ' + JSON.stringify(ok));

            sudo.can = () => false;
            pinRefusal(await pipeline.runtimeRun('op-sudo'), 'SUDO_DENIED', 401, 'sudo denied');
            sudo.can = () => true;

            sandbox.can = () => false;
            pinRefusal(await pipeline.runtimeRun('op-sandbox'), 'CAPABILITY_NOT_ALLOWED', 403, 'sandbox denied');
            sandbox.can = () => true;

            qos.check = async () => false;
            pinRefusal(await pipeline.runtimeRun('op-qos'), 'RATE_LIMIT_EXCEEDED', 429, 'qos denied');
            qos.check = async () => true;

            escrow.can = () => false;
            pinRefusal(await pipeline.runtimeRun('op-escrow'), 'ESCROW_DENIED', 429, 'escrow denied');
            escrow.can = () => true;

            legal.checkGate = () => false;
            const legalRes = await pipeline.runtimeRun('op-legal');
            pinRefusal(legalRes, 'PERMISSION_DENIED', 403, 'legal denied');
            assert.strictEqual(legalRes.blocked, true, 'legal refusal lost blocked:true');
            legal.checkGate = () => true;

            sudo.can = () => { const e = new Error('sudo layer exploded'); e.code = 'E_TEST_LAYER_DOWN'; throw e; };
            const coded = await pipeline.runtimeRun('op-throw-coded');
            assert.strictEqual(coded.code, 'E_TEST_LAYER_DOWN', 'thrown coded error lost its code: ' + JSON.stringify(coded));
            assert.strictEqual(statusForResult(coded).status, 500, 'unknown thrown code maps 500');
            sudo.can = () => { throw new Error('plain failure'); };
            pinRefusal(await pipeline.runtimeRun('op-throw-plain'), 'INTERNAL_ERROR', 500, 'plain failure');
            sudo.can = () => true;

            pinRefusal(await pipeline.initLayers({ config: cfg }), 'CONFLICT', 409, 'Already running');
            await pipeline.runtimeStop({ deadlineMs: 500 });
            pinRefusal(await pipeline.runtimeRun('op-after-stop'), 'CONFLICT', 409, 'Not running');
        } finally {
            restore();
            try { await pipeline.runtimeStop({ deadlineMs: 500 }); } catch (e) { /* best effort */ }
        }
    });

    // ---------------------------------------------------------------- R1 ---
    await test('R1 recursion depth -> E_QUOTA 429; rate -> RATE_LIMIT_EXCEEDED 429; capability -> CAPABILITY_NOT_ALLOWED 403', async () => {
        const recursion = require(lib('recursion'));
        const qos = require(lib('qos'));
        const origCheck = qos.check;
        recursion.reset();
        try {
            const first = recursion.check('r120:dependent', 1);
            assert.strictEqual(first.allowed, true, 'CONTROL first check: ' + JSON.stringify(first));
            const second = recursion.check('r120:dependent', 1);
            assert.strictEqual(second.allowed, false, 'depth ceiling did not refuse');
            assert.strictEqual(second.reason, 'max_depth_exceeded', 'reason changed');
            pinRefusal(second, 'E_QUOTA', 429, '');
        } finally {
            recursion.reset();
        }
        try {
            qos.check = async () => { const e = new Error('window full'); throw e; };
            const rate = await recursion.checkAsync('r120:rate');
            assert.strictEqual(rate.allowed, false, 'rate refusal did not refuse');
            pinRefusal(rate, 'RATE_LIMIT_EXCEEDED', 429, 'Rate limited: window full');
        } finally {
            qos.check = origCheck;
        }
        try {
            qos.check = async () => true;
            sandbox.defaultSandbox.setCapabilities({ ...ALLOW, canRecurse: false });
            const cap = await recursion.checkAsync('r120:cap');
            assert.strictEqual(cap.allowed, false, 'capability denial did not refuse');
            pinRefusal(cap, 'CAPABILITY_NOT_ALLOWED', 403, 'Capability denied: canRecurse');
        } finally {
            qos.check = origCheck;
            sandbox.defaultSandbox.setCapabilities(ALLOW);
        }
    });

    // ---------------------------------------------------------------- X1 ---
    await test('X1 context rate refusal -> RATE_LIMIT_EXCEEDED 429; brain not loaded -> BRAIN_LOAD_FAIL 500', async () => {
        const Module = require('module');
        const qos = require(lib('qos'));
        const origLoad = Module._load;
        let context;
        // Load context with brain require blocked for context.js only, BEFORE
        // context ever resolves ./brain, so both 'Brain not loaded' branches are
        // reachable in an isolated module instance.
        Module._load = function (request, parent) {
            if (request === './brain' && parent && /lib[\/\\]context\.js$/.test(parent.filename)) {
                throw new Error('pin: brain module unavailable');
            }
            return origLoad.apply(this, arguments);
        };
        try {
            context = require(lib('context'));
            const notLoaded = await context.build({});
            pinRefusal(notLoaded, 'BRAIN_LOAD_FAIL', 500, 'Brain not loaded');
            const notLoadedBrain = await context.buildBrain('r120-none');
            pinRefusal(notLoadedBrain, 'BRAIN_LOAD_FAIL', 500, 'Brain not loaded');
        } finally {
            Module._load = origLoad;
        }

        // Rate limit pin on the normal context module (brain available).
        const freshContext = require(lib('context'));
        const origProceed = qos.canProceed;
        qos.canProceed = () => false;
        try {
            const limited = await freshContext.build({});
            pinRefusal(limited, 'RATE_LIMIT_EXCEEDED', 429, 'Rate limited');
        } finally {
            qos.canProceed = origProceed;
        }
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
