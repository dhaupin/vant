/**
 * Vant Agents — work-item lifecycle (P3 #32 split)
 *
 * Delegation + work tracking: delegate (sync, recursion-guarded, pipeline-
 * executed), the async stream queue (delegateAsync/pollWork/completeWork),
 * delegator sign-off (approve/reject/signOff), and work-item bookkeeping
 * (setDeadline/retry/escalate/setPriority). Bodies moved VERBATIM from the
 * agents.js monolith (requires deepened one level).
 *
 * (P2 #26 DE-MULTIPLEXED, pass 21) Bookkeeping fns (setDeadline/retry/
 * escalate/setPriority) now read/write the dedicated _workItems Map instead
 * of the shared _messages Map, which previously also carried conversation
 * buffers ('conv:*') and event listeners ('event:*'). The stream queue keeps
 * its own records in lib/stream.js (_work) — delegateAsync returns THAT id;
 * sign-off (approve/reject/signOff) goes through stream.complete() and is
 * unaffected. Two-tier lookup below preserves the old fail-safe contract:
 * items stored in _messages by older paths still resolve.
 */

const internal = require('./internal');

const runtime = require('../vant');
const stream = require('../stream');
const guard = require('../recursion');  // Unified recursion guard
const pipeline = require('../pipeline');
const delegation = require('../delegation'); // #583 deputy wall + chain
const separation = require('./separation');   // T1006 proposer/blesser split

const { _agents, _messages, _workItems, _emit } = internal;

// ==================== PER-AGENT RUNTIME BUDGET (vant#586) ====================
//
// THE GAP, measured on this tree: a fixture agent ran 300 delegations in 13 s,
// 300 accepted and 0 refused. `lib/escrow.js` budgets SPEND, `lib/qos.js`
// throttles the process, and the recursion wall bounds re-entrancy - none of
// them is a ceiling on ONE agent's steps, wall clock or call rate, so a loop on
// cheap calls runs until the operator notices the queue depth (or the bill).
//
// THE RULE: every dispatch to an agent is charged against that agent's budget
// BEFORE the work runs. A ceiling of 0 means "off" and is the only value that
// can be raised; an explicit per-agent limit may only narrow it. The refusal is
// returned (not thrown), carries the numbers, and lands in the audit ledger -
// a silent stop would look like an idle agent.
const BUDGET_KEYS = ['maxSteps', 'maxWallMs', 'maxToolCallsPerMin'];
const BUDGET_DEFAULTS = Object.freeze({
    // Generous, because the ceiling is a runaway stop, not a workflow shaper.
    maxSteps: 1000,
    maxWallMs: 30 * 60 * 1000,
    maxToolCallsPerMin: 0   // off: bursts are legitimate, a step total is not
});
const BUDGET_WINDOW_MS = 60 * 1000;
const _budgetState = new Map();   // agentId -> { steps, startedAt, calls[] }
const _budgetLimits = new Map();  // agentId -> explicit (narrowed) ceilings

function _budgetNum(v) {
    const n = Number(v);
    return (v === null || v === undefined || v === '') ? null : (Number.isFinite(n) && n >= 0 ? n : null);
}

/** Resolve the installed ceilings: the config key over the compiled default. */
function budgetDefaults() {
    let cfg = null;
    try { cfg = require('../config'); } catch (e) { /* no config module: the defaults stand */ }
    const out = {};
    for (const k of BUDGET_KEYS) {
        let raw = null;
        try {
            raw = cfg && typeof cfg.get === 'function' ? _budgetNum(cfg.get('agents.' + k)) : null;
        } catch (e) {
            // A denied config read (a locked sandbox, a fresh tree) must not
            // turn a CEILING into a crash: the compiled default is the wall.
            // Measured by tests/integration-criticals.test.js (agents 2).
            raw = null;
        }
        out[k] = raw === null ? BUDGET_DEFAULTS[k] : raw;
    }
    return out;
}

function _budgetLimitsFor(agentId) {
    return Object.assign(budgetDefaults(), _budgetLimits.get(agentId) || {});
}

function _budgetStateFor(agentId) {
    let s = _budgetState.get(agentId);
    if (!s) {
        s = { steps: 0, startedAt: Date.now(), calls: [] };
        _budgetState.set(agentId, s);
    }
    return s;
}

/** What is left for this agent right now (the `vant agents` payload). */
function budgetFor(agentId) {
    const limits = _budgetLimitsFor(agentId);
    const s = _budgetStateFor(agentId);
    const now = Date.now();
    const calls = s.calls.filter((t) => now - t < BUDGET_WINDOW_MS);
    return {
        agentId,
        steps: s.steps,
        elapsedMs: now - s.startedAt,
        callsLastMinute: calls.length,
        limits,
        remainingSteps: limits.maxSteps > 0 ? Math.max(0, limits.maxSteps - s.steps) : null,
        remainingMs: limits.maxWallMs > 0 ? Math.max(0, limits.maxWallMs - (now - s.startedAt)) : null
    };
}

/** Grade one dispatch. `{allowed:true}` or a named refusal. */
function checkBudget(agentId) {
    const limits = _budgetLimitsFor(agentId);
    const s = _budgetStateFor(agentId);
    const now = Date.now();
    s.calls = s.calls.filter((t) => now - t < BUDGET_WINDOW_MS);
    const budget = budgetFor(agentId);
    // NOTE: the ceiling is named `ceiling`, never `allowed`: a shorthand
    // `allowed` here would overwrite the boolean with the ceiling NUMBER, and a
    // truthy `{allowed: 1}` reads as a pass (measured during this change).
    const refuse = (limit, used, ceiling) => ({
        allowed: false,
        code: 'E_AGENT_BUDGET',
        limit,
        used,
        ceiling,
        budget,
        error: 'Agent budget exhausted: ' + limit + ' ' + used + '/' + ceiling
    });
    if (limits.maxSteps > 0 && s.steps >= limits.maxSteps) return refuse('maxSteps', s.steps, limits.maxSteps);
    const elapsed = now - s.startedAt;
    if (limits.maxWallMs > 0 && elapsed >= limits.maxWallMs) return refuse('maxWallMs', elapsed, limits.maxWallMs);
    if (limits.maxToolCallsPerMin > 0 && s.calls.length >= limits.maxToolCallsPerMin) {
        // (round 117) the per-minute window knows when its oldest call leaves:
        // the refusal names the real wait. A step or wall-clock ceiling has
        // no window, so those refusals name no time (the door sends no header).
        return Object.assign(refuse('maxToolCallsPerMin', s.calls.length, limits.maxToolCallsPerMin), {
            retryAfterSeconds: Math.max(1, Math.ceil(((s.calls[0] || now) + BUDGET_WINDOW_MS - now) / 1000))
        });
    }
    return { allowed: true, budget };
}

/** Charge an accepted dispatch. */
function chargeBudget(agentId) {
    const s = _budgetStateFor(agentId);
    s.steps++;
    s.calls.push(Date.now());
    return s.steps;
}

/**
 * Set explicit per-agent ceilings. Attenuation only: a value may narrow an
 * installed ceiling (or set one where none was on), never widen it.
 */
function setBudget(agentId, limits) {
    if (typeof agentId !== 'string' || !agentId) {
        return { error: 'agentId is required', code: 'E_AGENT_BUDGET_INPUT' };
    }
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
        return { error: 'limits must be an object', code: 'E_AGENT_BUDGET_INPUT' };
    }
    const base = _budgetLimitsFor(agentId);
    const next = {};
    for (const k of BUDGET_KEYS) {
        if (limits[k] === undefined) continue;
        const n = _budgetNum(limits[k]);
        if (n === null) return { error: k + ' must be a number >= 0', code: 'E_AGENT_BUDGET_INPUT' };
        if (base[k] > 0 && n > base[k]) {
            return { error: 'a budget may only narrow: ' + k + ' ' + n + ' > ' + base[k], code: 'E_AGENT_BUDGET_WIDEN' };
        }
        next[k] = n;
    }
    if (!Object.keys(next).length) return { error: 'no known budget key in the request', code: 'E_AGENT_BUDGET_INPUT' };
    _budgetLimits.set(agentId, Object.assign(_budgetLimits.get(agentId) || {}, next));
    return { agentId, limits: _budgetLimitsFor(agentId), narrowed: next };
}

/** Clear one agent's usage (a new round of work, or after an operator reset). */
function resetBudget(agentId) {
    _budgetState.delete(agentId);
    return { agentId, reset: true, budget: budgetFor(agentId) };
}

/**
 * Drop an agent's ceiling with the agent itself.
 *
 * THE BOUND (scripts/scan-bounds.js flagged the map before this existed): an
 * explicit ceiling belongs to a LIVE agent, so it must leave when the agent
 * leaves. `core.terminate` and `core.prune` call this; without it the map grew
 * with every spawn this process ever saw, not with the roster.
 */
function clearBudget(agentId) {
    const had = _budgetLimits.delete(agentId) || _budgetState.delete(agentId);
    return { agentId, cleared: had };
}

/** The refusal shape both dispatch paths return. */
function budgetRefusal(agentId, verdict, task) {
    _emit('agent:budget:refused', {
        agentId,
        limit: verdict.limit,
        used: verdict.used,
        ceiling: verdict.ceiling,
        timestamp: Date.now()
    });
    const audited = delegation.record('agent:budget:refused', {
        agent: agentId,
        actor: internal.getCurrentAgentId(),
        limit: verdict.limit,
        used: verdict.used,
        ceiling: verdict.ceiling,
        operation: (task && task.operation) || 'mcp'
    });
    return {
        agentId,
        error: verdict.error,
        code: verdict.code,
        limit: verdict.limit,
        used: verdict.used,
        ceiling: verdict.ceiling,
        budget: verdict.budget,
        // (round 117) the window hint (maxToolCallsPerMin only; absent for a
        // step or wall-clock ceiling, which waiting does not clear)
        ...(verdict.retryAfterSeconds ? { retryAfterSeconds: verdict.retryAfterSeconds } : {}),
        partial: true,
        audit: audited
    };
}

/**
 * Delegate task to agent
 */
async function delegate(agentId, task) {
    const agent = _agents.get(agentId);
    if (!agent) {
        return { error: 'Agent not found: ' + agentId, code: 'NOT_FOUND' };
    }

    // (vant#586) THE CEILING: charge the dispatch before any work runs, so a
    // loop stops at the budget instead of at the operator's patience.
    const budgetVerdict = checkBudget(agentId);
    if (!budgetVerdict.allowed) return budgetRefusal(agentId, budgetVerdict, task);
    chargeBudget(agentId);

    // (issue #583) THE DEPUTY WALL. Delegated work runs on the ACTOR's request,
    // so it is graded against the actor's attenuated capability set - not the
    // helper's process posture, which is how a read-only agent got write work
    // done by asking a broader peer. ROOT (the operator, or an actor outside the
    // crew registry) defers to the pipeline gates exactly as before, so an
    // unattenuated install behaves identically. The verdict is audited either
    // way: a refused escalation is evidence.
    const actorId = internal.getCurrentAgentId();
    const requiredCapability = delegation.capabilityFor(task);
    const verdict = delegation.authorize(actorId, requiredCapability);
    if (!verdict.allowed) {
        _emit('agent:delegate:refused', {
            agentId,
            actor: actorId,
            capability: requiredCapability,
            chain: verdict.chain.chain,
            timestamp: Date.now()
        });
        const audited = delegation.record('delegation:refused', {
            actor: actorId,
            agent: agentId,
            chain: verdict.chain.label,
            capability: requiredCapability,
            operation: (task && task.operation) || 'mcp',
            reason: verdict.code
        });
        return {
            agentId,
            error: verdict.error,
            code: verdict.code,
            capability: requiredCapability,
            actor: actorId,
            chain: verdict.chain.chain,
            audit: audited
        };
    }

    // SECURITY: Check delegation depth using unified recursion guard
    const depthCheck = guard.check('delegate:' + agentId);
    if (!depthCheck.allowed) {
        _emit('agent:delegate:blocked', { agentId, depth: depthCheck.depth, max: depthCheck.max });
        return { error: 'Delegation depth exceeded', code: 'E_DELEGATE_DEPTH', depth: depthCheck.depth, max: depthCheck.max };
    }

    // SECURITY: Check team permissions if teams enabled
    if (agent.team) {
        try {
            const teams = require('../teams');
            // Map operation to permission
            const permMap = {
                'brainSave': 'canWrite',
                'brainLoad': 'canRead',
                'brainDelete': 'canDelete',
                'execute': 'canExecute',
                'deploy': 'canDeploy'
            };
            const requiredPerm = permMap[task.operation];
            if (requiredPerm && !teams.can(agentId, requiredPerm)) {
                guard.release('delegate:' + agentId);
                return { error: 'Permission denied', code: 'E_TEAM_PERM', required: requiredPerm };
            }
        } catch (e) { /* teams not available */ }
    }

    agent.state = 'working';
    agent.lastSeen = Date.now();
    agent.task = task;

    // SECURITY: Run through unified pipeline
    const isWrite = task.operation === 'act' || (task.mcp?.tool &&
        (task.mcp.tool.startsWith('brain_save') || task.mcp.tool.startsWith('storage_write')));
    const mode = isWrite ? pipeline.PRIVATE : pipeline.PUBLIC;

    // EVENT: delegating
    _emit('agent:delegating', { agentId, task: task.operation || 'mcp', timestamp: Date.now() });

    // Execute in agent context through pipeline
    let result;
    let failure = null;
    try {
        result = await pipeline.run(
            { name: 'agents:execute', task, mode: isWrite ? 'write' : 'read' },
            async () => {
                if (task.mcp?.tool && agent.mcp) {
                    return await agent.mcp.execute(task.mcp.tool, task.mcp.args || {});
                } else {
                    return await runtime.act(task.operation, task.options);
                }
            },
            { mode }
        );
    } catch (e) {
        failure = e;
    } finally {
        // Release delegation depth using unified guard
        guard.release('delegate:' + agentId);
    }

    // The agent leaves 'working' on BOTH paths: the idle assignment used to
    // sit after the pipeline call, so a throwing task stranded the agent in
    // 'working' for the rest of the process.
    agent.state = 'idle';
    agent.lastSeen = Date.now();

    if (failure) {
        // The terminal half of the delegation ledger. transform.js listens for
        // `agent:failed`/`agent:completed`; nothing emitted them, so every
        // delegation stayed 'active' forever and the active map never drained.
        _emit('agent:failed', {
            agentId,
            task: task.operation || 'mcp',
            error: failure.message,
            timestamp: Date.now()
        });
        throw failure;
    }

    // (round-21 audit) A RETURNED refusal is a failure too. Both executions
    // above can answer an error object WITHOUT throwing: `runtime.act` returns
    // {error, code:'ERROR'} for a refused operation, and an MCP tool returns
    // its own typed refusal ({error:'MCP_INPUT_INVALID', problems:[...]}).
    // This path never looked at the value, so every failed delegation was
    // acked as 'agent:completed' with a positive trust record - measured: a
    // brain_read with a missing required param gained +0.02 and emitted
    // agent:completed, exactly the receipt an honest failure must not mint.
    // Grade the result before the success branch; the thrown path above keeps
    // its own rethrow, and an operation that legitimately RETURNS an error
    // value (act() wraps it as {success:true, result}) is still a success.
    const returnedError = (result && typeof result === 'object' && result.error) ? result.error : null;
    if (returnedError) {
        const message = typeof returnedError === 'string'
            ? returnedError
            : String((returnedError && (returnedError.message || returnedError.error)) || 'delegation failed');
        const code = (result && result.code) || 'E_DELEGATE_FAILED';
        _emit('agent:failed', {
            agentId,
            task: task.operation || 'mcp',
            error: message,
            code,
            timestamp: Date.now()
        });
        return { agentId, error: message, code };
    }

    // EVENT: delegated (accepted) then completed (terminal). The delegation
    // chain rides the event AND the audit ledger (#583 acceptance: the row
    // names the chain, so a later reviewer can see who authorised the work).
    const audited = delegation.record('delegation:granted', {
        actor: actorId,
        agent: agentId,
        chain: verdict.chain.label,
        capability: requiredCapability,
        operation: task.operation || 'mcp',
        budget: { steps: budgetVerdict.budget.steps + 1, maxSteps: budgetVerdict.budget.limits.maxSteps }
    });
    _emit('agent:delegated', {
        agentId,
        task: task.operation || 'mcp',
        actor: actorId,
        chain: verdict.chain.chain,
        timestamp: Date.now()
    });
    _emit('agent:completed', {
        agentId,
        task: task.operation || 'mcp',
        result: 'success',
        timestamp: Date.now()
    });

    // Trust: Record successful delegation (positive interaction).
    // (round 52) The verdict used to be discarded: a delegation whose
    // reputation write was refused was indistinguishable from one that landed.
    // The run still succeeds (trust is evidence, not the work), but the caller
    // can now see that the score did not stick.
    const trust = internal._getTrust();
    let trustVerdict = null;
    if (trust && trust.record) {
        try {
            trustVerdict = trust.record(agentId, 'delegate', {
                positive: true,
                value: 0.02,
                note: `Completed: ${task.operation || 'mcp'}`
            });
        } catch (e) {
            trustVerdict = { persisted: false, code: 'E_TRUST_THROW', error: String((e && e.message) || e).slice(0, 200) };
        }
    }
    const trustPersisted = trustVerdict && typeof trustVerdict.persisted === 'boolean'
        ? trustVerdict.persisted
        : null; // no trust module / no verdict: absent, never a landed write
    const trustRefusal = trustPersisted === false
        ? { trustPersistCode: trustVerdict.code || 'E_TRUST_PERSIST_REFUSED' }
        : {};
    if (trustPersisted === false) {
        _emit('agent:trust_persist_failed', {
            agentId,
            code: trustRefusal.trustPersistCode,
            error: trustVerdict.error || null,
            timestamp: Date.now()
        });
    }

    return { agentId, result, trustPersisted, ...trustRefusal, chain: verdict.chain.chain, audit: audited };
}

/**
 * Delegate task to async queue (non-blocking)
 */
async function delegateAsync(agentId, task) {
    const agent = _agents.get(agentId);
    if (!agent) {
        return { error: 'Agent not found: ' + agentId, code: 'NOT_FOUND' };
    }

    // (vant#586) A queued task is a dispatch too: a loop that enqueues forever
    // is the same runaway with a buffer in front of it.
    const budgetVerdict = checkBudget(agentId);
    if (!budgetVerdict.allowed) return budgetRefusal(agentId, budgetVerdict, task);
    chargeBudget(agentId);

    // (issue #583) The async queue is the same deputy wall as delegate(): the
    // actor's set gates the capability, and the chain is recorded. A queued
    // task that skipped the gate would be the escalation path with extra steps.
    const actorId = internal.getCurrentAgentId();
    const requiredCapability = delegation.capabilityFor(task);
    const verdict = delegation.authorize(actorId, requiredCapability);
    if (!verdict.allowed) {
        delegation.record('delegation:refused', {
            actor: actorId,
            agent: agentId,
            chain: verdict.chain.label,
            capability: requiredCapability,
            operation: (task && task.operation) || 'mcp',
            queued: true,
            reason: verdict.code
        });
        return {
            agentId,
            error: verdict.error,
            code: verdict.code,
            capability: requiredCapability,
            actor: actorId,
            chain: verdict.chain.chain
        };
    }

    // Enqueue to agent's stream
    const result = await stream.enqueue(agentId, {
        ...task,
        delegatedBy: agent?.name || 'unknown'
    });

    // (P3 #35 find, pre-existing in the monolith) stream.enqueue runs the
    // sandbox→vaf→qos gate and returns {error:'sandbox_denied', capability}
    // on refusal — the monolith IGNORED that shape and reported status:'queued'
    // with workId:undefined anyway, so denied work silently vanished while the
    // caller believed it was queued. Propagate the gate verdict.
    if (result?.error) {
        agent.state = 'idle';
        return { agentId, error: result.error, capability: result.capability, code: 'E_GATE_DENIED' };
    }

    // Update agent state
    agent.state = 'delegated';
    agent.lastSeen = Date.now();

    const audited = delegation.record('delegation:queued', {
        actor: actorId,
        agent: agentId,
        chain: verdict.chain.label,
        capability: requiredCapability,
        operation: (task && task.operation) || 'mcp',
        budget: { steps: budgetVerdict.budget.steps + 1, maxSteps: budgetVerdict.budget.limits.maxSteps }
    });

    return {
        agentId,
        workId: result.id,
        status: 'queued',
        chain: verdict.chain.chain,
        audit: audited
    };
}

/**
 * Poll agent's queue for work
 */
async function pollWork(agentId) {
    const work = await stream.poll(agentId);
    if (work) {
        const agent = _agents.get(agentId);
        if (agent) {
            agent.state = 'working';
            agent.lastSeen = Date.now();
            agent.task = work.task;
        }
        return work;
    }
    // Return error object instead of undefined
    return { error: 'No work in queue', code: 'E_NO_WORK' };
}

/**
 * Complete delegated work
 */
async function completeWork(workId, result) {
    const workItem = await stream.complete(workId, result);

    // Update agent state
    if (workItem?.stream) {
        const agent = _agents.get(workItem.stream);
        if (agent) {
            agent.state = 'idle';
            agent.lastSeen = Date.now();
            agent.task = null;
        }
    }

    return workItem;
}

/**
 * (round 38) Re-open a work item whose FAST index entry the stream pruned.
 *
 * stream.complete()/fail() delete the id from the stream module's `_work`
 * lookup while the durable queue keeps the row (round 26 fixed an unbounded
 * index that way). Sign-off usually happens AFTER completeWork(), so approve()
 * called stream.complete() on an item that still exists in the queue but not
 * in the index and got `Work not found: w_...` — measured: the three-agent org
 * suite went red on its "completed and approved" pin, and the same shape would
 * hit any delegator that completes then signs off.
 *
 * The stream module exposes its own rehydrator (load()), so this stays inside
 * the work layer: find the id in the queues it lists, re-load that stream (which
 * rebuilds the index from the persisted rows), and let complete() do the write.
 * The index therefore only ever holds rows that are on disk for that stream,
 * never a growing graveyard of every completed item ever seen.
 */
async function _reopenQueuedWork(workId) {
    let names = [];
    try { names = stream.list() || []; } catch (e) { return false; }
    for (const name of names) {
        let rows = [];
        try { rows = stream.list(name) || []; } catch (e) { continue; }
        if (!Array.isArray(rows) || !rows.some((w) => w && w.id === workId)) continue;
        try {
            const loaded = await stream.load(name);
            return !!(loaded && loaded.loaded !== false);
        } catch (e) { return false; }
    }
    return false;
}

/**
 * Run a sign-off mutation, re-opening a queued-but-pruned work item once.
 * The refusal is only retried when it is exactly the missing-index shape; a
 * genuinely unknown id still answers the stream's own refusal verbatim.
 */
async function _signOffMutation(workId, payload) {
    let workItem = await stream.complete(workId, payload);
    if (workItem && workItem.error && /^Work not found/.test(String(workItem.error))) {
        if (await _reopenQueuedWork(workId)) {
            workItem = await stream.complete(workId, payload);
        }
    }
    return workItem;
}

/**
 * (T1006-VANT-3GZ7V) The separation verdict for one sign-off, or null when it may proceed.
 *
 * The signer is whoever the receipt would name (`runtime.getState().id`), the
 * worker is the queued row's `stream`. An unknown row is NOT refused here - the
 * stream owns the "Work not found" refusal, and duplicating it would turn one
 * honest refusal into two vocabularies. An unattributed signer is allowed and
 * recorded as such.
 */
function _separationRefusal(workId) {
    let row = null;
    try {
        row = _findQueuedWork(workId);
    } catch (e) { row = null; }
    if (!row) return null;
    const signerId = _signerId();
    const verdict = separation.signOffVerdict({ signerId, workItem: row });
    if (verdict.allowed) return null;
    _emit('agent:signoff:refused', {
        workId,
        signer: signerId || null,
        worker: verdict.worker,
        code: verdict.code,
        reason: verdict.reason,
        timestamp: Date.now()
    });
    return {
        error: verdict.reason,
        code: verdict.code,
        workId,
        signer: signerId || null,
        worker: verdict.worker
    };
}

/**
 * Who is signing. The ACTING agent (`getCurrentAgentId`) is the identity the
 * deputy wall grades and the one a crew call actually carries; the process
 * runtime id is a fallback for a standalone caller. Reading the runtime id
 * first would attribute every sign-off in one process to whoever ran init().
 */
function _signerId() {
    const acting = internal.getCurrentAgentId();
    if (acting) return acting;
    return (runtime.getState && runtime.getState().id) || null;
}

/** The queued row for an id, or null. Never throws for a missing row. */
function _findQueuedWork(workId) {
    if (!workId) return null;
    const direct = _workItems.get(workId);
    if (direct) return direct;
    let names = [];
    try { names = stream.list() || []; } catch (e) { return null; }
    for (const name of names) {
        let rows = [];
        try { rows = stream.list(name) || []; } catch (e) { continue; }
        const hit = (rows || []).find((w) => w && w.id === workId);
        if (hit) return hit;
    }
    return null;
}

/**
 * Approve work result (delegator sign-off)
 * @param {string} workId - Work ID to approve
 * @param {object} feedback - Optional feedback
 */
async function approve(workId, feedback = {}) {
    // (T1006-VANT-3GZ7V) SEPARATION OF DUTIES: the agent that did the work may not bless
    // it. The verdict is taken against the QUEUED row (its `stream` is the
    // worker), so it is decided before anything is written.
    const separationRefusal = _separationRefusal(workId);
    if (separationRefusal) return separationRefusal;

    const workItem = await _signOffMutation(workId, {
        status: 'approved',
        approvedAt: Date.now(),
        approvedBy: _signerId(),
        feedback
    });

    // (crew-doors census 2026-10-27) the ack must be GROUNDED: stream.complete
    // already refuses unknown work typed ({error:'Work not found: id'}), but
    // the old body ignored it and acked approved:true for work that never
    // existed - a sibling of completeWork/retry/escalate that refused the
    // same id honestly. Pass the stream's refusal through verbatim (or the
    // setDeadline vocabulary when the stream answers nothing).
    if (!workItem || workItem.error) {
        return (workItem && workItem.error) ? workItem : { error: 'Work not found' };
    }

    // Mark agent as idle again
    if (workItem?.stream) {
        const agent = _agents.get(workItem.stream);
        if (agent) {
            agent.state = 'approved';
        }
    }

    return { approved: true, workId, feedback };
}

/**
 * Reject work result (delegator sign-off)
 * @param {string} workId - Work ID to reject
 * @param {string} reason - Rejection reason
 */
async function reject(workId, reason) {
    // (T1006-VANT-3GZ7V) the split covers reject too: a worker that can flip its own
    // status has the same unilateral power a self-approval would give it.
    const separationRefusal = _separationRefusal(workId);
    if (separationRefusal) return separationRefusal;

    const workItem = await _signOffMutation(workId, {
        status: 'rejected',
        rejectedAt: Date.now(),
        rejectedBy: _signerId(),
        reason
    });

    // (crew-doors census 2026-10-27) grounded ack for reject, same law as
    // approve: the stream refuses unknown work typed - pass it through,
    // never a rejected:true receipt for work that never existed.
    if (!workItem || workItem.error) {
        return (workItem && workItem.error) ? workItem : { error: 'Work not found' };
    }

    // Return to working state
    if (workItem?.stream) {
        const agent = _agents.get(workItem.stream);
        if (agent) {
            agent.state = 'rejected';
            agent.feedback = reason;
        }
    }

    return { rejected: true, workId, reason };
}

/**
 * Sign-off on work (delegator approval)
 * @param {string} workId - Work ID
 * @param {boolean} approved - true=approve, false=reject
 * @param {object} notes - Notes/feedback
 */
async function signOff(workId, approved = true, notes = {}) {
    if (approved) {
        return approve(workId, notes);
    } else {
        return reject(workId, notes.reason || 'Rejected by delegator');
    }
}

/**
 * Work-item Map lookup (P2 #26): dedicated _workItems first; fall back to
 * the legacy shared _messages Map for bare-key items stored by pre-split
 * paths. Namespaced keys are core.js domains, never work items — a 'conv:*'
 * value is a message array and an 'event:*' value is a listener array, so
 * bookkeeping must skip them (pre-fix, setPriority('event:foo') set .priority
 * ON the array). All bookkeeping mutates the item in place (Maps hold
 * references), so no write-back to a specific Map is needed.
 */
function _findWorkItem(workId) {
    if (_workItems.has(workId)) return _workItems.get(workId);
    if (!/^(conv|event):/.test(workId) && _messages.has(workId)) return _messages.get(workId);
    return undefined;
}

/**
 * Set deadline on work (auto-timeout)
 */
function setDeadline(workId, ms, onTimeout = 'fail') {
    const workItem = _findWorkItem(workId);
    if (!workItem) return { error: 'Work not found', code: 'NOT_FOUND' };

    const deadline = Date.now() + ms;
    workItem.deadline = deadline;
    workItem.onTimeout = onTimeout;

    // Schedule auto-handle
    setTimeout(async () => {
        if (onTimeout === 'fail') {
            await reject(workId, 'Deadline exceeded');
        } else if (onTimeout === 'escalate') {
            await escalate(workId, 'deadline exceeded');
        }
    }, ms);

    return { deadline, workId };
}

/**
 * Retry failed work
 */
async function retry(workId, options = {}) {
    const { maxRetries = 3, delay = 1000 } = options;

    const workItem = _findWorkItem(workId);
    if (!workItem) return { error: 'Work not found', code: 'NOT_FOUND' };

    const retries = (workItem.retries || 0) + 1;
    if (retries > maxRetries) {
        return { error: 'Max retries exceeded', code: 'CONFLICT' };
    }

    workItem.retries = retries;
    workItem.retryAt = Date.now() + delay;

    // Queue retry
    setTimeout(async () => {
        workItem.state = 'retrying';
        // Re-delegate to same agent
        if (workItem.agentId) {
            await delegate(workItem.agentId, workItem.task);
        }
    }, delay);

    return { retried: true, workId, retries, maxRetries };
}

/**
 * Escalate to human (notify)
 */
async function escalate(workId, reason) {
    const workItem = _findWorkItem(workId);
    if (!workItem) return { error: 'Work not found', code: 'NOT_FOUND' };

    workItem.escalated = true;
    workItem.escalatedAt = Date.now();
    workItem.escalationReason = reason;

    // Notify via msg system
    try {
        const msg = require('../msg');
        msg.send('@human', {
            type: 'escalation',
            workId,
            reason,
            agentId: runtime.getState().id,
            timestamp: Date.now()
        });
    } catch (e) {
        console.log('[agents] Escalation notification failed:', e.message);
    }

    return { escalated: true, workId, reason };
}

/**
 * Set priority on work (1-10, 10=highest)
 */
function setPriority(workId, priority = 5) {
    const workItem = _findWorkItem(workId);
    if (!workItem) return { error: 'Work not found', code: 'NOT_FOUND' };

    workItem.priority = Math.min(10, Math.max(1, priority));
    return { priority: workItem.priority, workId };
}

module.exports = {
    delegate,
    delegateAsync,
    // Runtime budget (vant#586)
    budgetDefaults,
    budgetFor,
    setBudget,
    resetBudget,
    clearBudget,
    pollWork,
    completeWork,
    approve,
    reject,
    signOff,
    setDeadline,
    retry,
    escalate,
    setPriority
};
