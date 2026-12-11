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

const { _agents, _messages, _workItems, _emit } = internal;

/**
 * Delegate task to agent
 */
async function delegate(agentId, task) {
    const agent = _agents.get(agentId);
    if (!agent) {
        return { error: 'Agent not found: ' + agentId };
    }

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
        operation: task.operation || 'mcp'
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
        return { error: 'Agent not found: ' + agentId };
    }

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

    const audited = delegation.record('delegation:queued', {
        actor: actorId,
        agent: agentId,
        chain: verdict.chain.label,
        capability: requiredCapability,
        operation: (task && task.operation) || 'mcp'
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
 * Approve work result (delegator sign-off)
 * @param {string} workId - Work ID to approve
 * @param {object} feedback - Optional feedback
 */
async function approve(workId, feedback = {}) {
    const workItem = await _signOffMutation(workId, {
        status: 'approved',
        approvedAt: Date.now(),
        approvedBy: runtime.getState().id,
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
    const workItem = await _signOffMutation(workId, {
        status: 'rejected',
        rejectedAt: Date.now(),
        rejectedBy: runtime.getState().id,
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
    if (!workItem) return { error: 'Work not found' };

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
    if (!workItem) return { error: 'Work not found' };

    const retries = (workItem.retries || 0) + 1;
    if (retries > maxRetries) {
        return { error: 'Max retries exceeded' };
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
    if (!workItem) return { error: 'Work not found' };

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
    if (!workItem) return { error: 'Work not found' };

    workItem.priority = Math.min(10, Math.max(1, priority));
    return { priority: workItem.priority, workId };
}

module.exports = {
    delegate,
    delegateAsync,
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
