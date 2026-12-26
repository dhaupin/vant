/**
 * Delegation attenuation + chain (issue #583, the deputy problem)
 *
 * A delegation must never exceed the delegator. Today capability checks are
 * evaluated per process against the sandbox/sudo posture, so a low-privilege
 * agent can hand work to a broader helper and the work runs with the helper's
 * rights: the classic confused deputy. That needs no exploit, only a request.
 *
 * The model here is a set, not a switch:
 *
 *   ROOT (null)   the operator / the process posture. NOT a set: the sandbox,
 *                 sudo scopes and durable grants decide, exactly as before.
 *   []            no capabilities. Deny every capability-gated delegation.
 *   ['canRead']   an explicit set. Membership is the verdict.
 *
 * Attenuation is the intersection law:
 *
 *   attenuate(ROOT,  requested) -> requested      (root has everything)
 *   attenuate(caps,  null)      -> caps           (inherit, never widen)
 *   attenuate(caps,  requested) -> caps ∩ requested
 *
 * It is never a union and never a default. An explicit capability request that
 * cannot be verified (an unknown parent) is REFUSED, not trusted: a grant you
 * cannot check is a grant you must not make.
 *
 * Consumers:
 *   lib/agents/core.js  spawn()            sets agent.capabilities
 *   lib/agents/work.js  delegate/Async()    gates the actor + records the chain
 *   lib/mcp.js          the door            sees the same refusal via work.js
 *
 * Pins: tests/delegation-attenuation.test.js
 */

'use strict';

const errors = require('./error');

/** The operator / process posture. Not an empty set: the gates decide. */
const ROOT = null;

/** Bound on a parent walk: a chain longer than this is a cycle or corruption. */
const MAX_CHAIN = 32;

/**
 * Operation -> required capability. Reads are listed explicitly; anything
 * unrecognised needs the generic power to run work (canExecute), which is the
 * fail-closed direction for a set that only grows narrower.
 */
const OPERATION_CAPABILITIES = Object.freeze({
    brainLoad: 'canRead',
    brainRead: 'canRead',
    read: 'canRead',
    search: 'canRead',
    brainSave: 'canWrite',
    brainWrite: 'canWrite',
    write: 'canWrite',
    brainDelete: 'canDelete',
    delete: 'canDelete',
    execute: 'canExecute',
    act: 'canExecute',
    deploy: 'canDeploy',
    spawn: 'canSpawn',
    agentSpawn: 'canSpawn',
    network: 'canNetwork',
    fetch: 'canNetwork'
});

/** MCP tool prefixes -> capability (longest intent wins, checked in order). */
const TOOL_CAPABILITIES = [
    // (vant#583 follow-through) Minting or handing off work is the spawn power,
    // not the generic execute power. Measured: without this row `agent_spawn`
    // and `work_assign` derived `canExecute`, so a read-only deputy could be
    // asked to mint a crew and the derivation said "fine".
    [/^(agent_spawn|agent_delegate|agent_terminate|work_assign|work_spawn)/, 'canSpawn'],
    [/^(brain_save|storage_write|memory_write|vant_memory_write)/, 'canWrite'],
    [/^(brain_read|brain_load|storage_read|search|vant_search)/, 'canRead'],
    [/^(brain_delete|storage_delete|memory_delete)/, 'canDelete'],
    [/^(exec|shell|compute|sudo)/, 'canExecute']
];

/**
 * Strict normalization for API callers: null/undefined mean ROOT, an array of
 * non-empty strings is a set (deduped, order kept), anything else is a caller
 * bug and answers a typed refusal.
 */
function normalizeCaps(value, label) {
    if (value === null || value === undefined) return ROOT;
    if (!Array.isArray(value)) {
        throw new errors.VantError(
            'delegation: ' + (label || 'capabilities') + ' must be an array of capability names or null, got ' +
            (value === null ? 'null' : typeof value),
            { code: 'E_DELEGATION_INPUT_INVALID', retryable: false });
    }
    const out = [];
    for (const entry of value) {
        if (typeof entry !== 'string' || entry.length === 0) {
            throw new errors.VantError(
                'delegation: ' + (label || 'capabilities') + ' holds a non-string capability: ' + JSON.stringify(entry),
                { code: 'E_DELEGATION_INPUT_INVALID', retryable: false });
        }
        if (!out.includes(entry)) out.push(entry);
    }
    return out;
}

/**
 * Tolerant read of a STORED capability field (an agent record, possibly from a
 * disk that predates this module). A malformed value is not trusted: it reads
 * as no capabilities, the fail-closed direction.
 */
function readCaps(value) {
    if (value === null || value === undefined) return ROOT;
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const entry of value) {
        if (typeof entry === 'string' && entry.length > 0 && !out.includes(entry)) out.push(entry);
    }
    return out;
}

/**
 * The intersection law. Returns ROOT (null), or a fresh array.
 */
function attenuate(parentCaps, requestedCaps) {
    const parent = normalizeCaps(parentCaps, 'parent capabilities');
    const requested = normalizeCaps(requestedCaps, 'requested capabilities');
    if (parent === ROOT) return requested === ROOT ? ROOT : requested.slice();
    if (requested === ROOT) return parent.slice();
    if (parent.includes('*') || requested.includes('*')) {
        // A wildcard is the whole universe on the side that holds it.
        if (parent.includes('*') && requested.includes('*')) return ['*'];
        return (parent.includes('*') ? requested : parent).slice();
    }
    return parent.filter((cap) => requested.includes(cap));
}

/**
 * Is `capability` inside the set? ROOT defers to the gates (true: they decide).
 * An empty set, an empty name or an unknown name is a refusal.
 */
function allows(caps, capability) {
    const set = normalizeCaps(caps, 'capabilities');
    if (set === ROOT) return true;
    if (typeof capability !== 'string' || capability.length === 0) return false;
    return set.includes('*') || set.includes(capability);
}

/** Which capability a delegated task needs. `task.capability` wins. */
function capabilityFor(task) {
    if (task && typeof task.capability === 'string' && task.capability.length > 0) return task.capability;
    const op = task && typeof task.operation === 'string' ? task.operation : null;
    if (op && Object.prototype.hasOwnProperty.call(OPERATION_CAPABILITIES, op)) return OPERATION_CAPABILITIES[op];
    const tool = task && task.mcp && typeof task.mcp.tool === 'string' ? task.mcp.tool : null;
    if (tool) {
        for (const [pattern, cap] of TOOL_CAPABILITIES) {
            if (pattern.test(tool)) return cap;
        }
    }
    // Unknown work still runs code: the generic power is the honest require.
    return 'canExecute';
}

// The registry lookup is lazy: lib/agents/internal.js requires lib/error and
// the storage tree, and delegation is loaded from inside that tree.
function defaultLookup(agentId) {
    try {
        return require('./agents/internal')._agents.get(agentId) || null;
    } catch (e) {
        return null;
    }
}

function _lookup(lookup) {
    return typeof lookup === 'function' ? lookup : defaultLookup;
}

/**
 * The effective set of an agent. `known:false` means the id is not in the crew
 * registry: that is the operator (or a caller outside the crew), whose limits
 * are the process posture, so its caps are ROOT.
 */
function capsOf(agentId, lookup) {
    const get = _lookup(lookup);
    if (typeof agentId !== 'string' || agentId.length === 0) return { known: false, caps: ROOT };
    const agent = get(agentId);
    if (!agent) return { known: false, caps: ROOT };
    return { known: true, caps: readCaps(agent.capabilities) };
}

/**
 * The delegation chain, nearest first: [actor, delegator, ..., root].
 * `label` is the audit-row shape: `actor <- delegator <- operator`.
 * Cycle-safe and bounded (MAX_CHAIN).
 */
function chainFor(agentId, lookup) {
    const get = _lookup(lookup);
    const chain = [];
    const seen = new Set();
    let current = agentId;
    while (typeof current === 'string' && current.length > 0 && !seen.has(current) && chain.length < MAX_CHAIN) {
        seen.add(current);
        chain.push(current);
        const agent = get(current);
        if (!agent || !agent.parent) break;
        current = agent.parent;
    }
    return { chain, label: chain.join(' <- ') };
}

/**
 * The spawn-time verdict for a capability grant.
 *
 * No explicit request: the child inherits the parent's set (never wider).
 * Explicit request: parent's set ∩ request, or REFUSED when the parent cannot
 * be resolved (an unverifiable grant is not made).
 */
function childCaps(parentId, requestedCaps, lookup) {
    const requestedExplicit = requestedCaps !== undefined && requestedCaps !== null;
    const parent = parentId ? capsOf(parentId, lookup) : { known: true, caps: ROOT }; // no parent = the operator
    if (requestedExplicit) {
        if (!parent.known) {
            return {
                error: 'Delegation refused: parent ' + parentId + ' is not in the crew registry, so a ' +
                    'capability grant to the child cannot be verified',
                code: 'E_DELEGATION_PARENT_UNKNOWN',
                parent: parentId
            };
        }
        return {
            caps: attenuate(parent.caps, requestedCaps),
            parent: parentId || null,
            inherited: false
        };
    }
    return { caps: parent.caps, parent: parentId || null, inherited: true };
}

/**
 * The actor verdict for a delegation. ROOT defers to the gates; a set must
 * contain the task's required capability.
 */
function authorize(actorId, capability, lookup) {
    const actor = capsOf(actorId, lookup);
    const chain = chainFor(actorId, lookup);
    if (actor.caps === ROOT) {
        return { allowed: true, actor: actorId, caps: ROOT, capability, chain };
    }
    if (!allows(actor.caps, capability)) {
        return {
            allowed: false,
            actor: actorId,
            caps: actor.caps,
            capability,
            chain,
            code: 'E_DELEGATE_CAPABILITY',
            error: 'Delegation refused: ' + actorId + ' holds ' +
                (actor.caps.length ? actor.caps.join(',') : 'no capabilities') +
                ' and the task needs ' + capability
        };
    }
    return { allowed: true, actor: actorId, caps: actor.caps, capability, chain };
}

/**
 * Write the delegation row. The audit ledger is the evidence surface, so a
 * failure to write is REPORTED (never thrown, never swallowed): the caller
 * still holds the fact and can say it did not land.
 */
function record(event, row) {
    try {
        const audit = require('./audit');
        if (!audit || typeof audit.log !== 'function') {
            return { recorded: false, code: 'E_AUDIT_UNAVAILABLE' };
        }
        audit.log(event, row);
        return { recorded: true };
    } catch (e) {
        return { recorded: false, code: 'E_AUDIT_THROW', error: String((e && e.message) || e).slice(0, 200) };
    }
}

module.exports = {
    ROOT,
    MAX_CHAIN,
    OPERATION_CAPABILITIES,
    normalizeCaps,
    readCaps,
    attenuate,
    allows,
    capabilityFor,
    capsOf,
    chainFor,
    childCaps,
    authorize,
    record
};
