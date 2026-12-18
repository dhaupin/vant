/**
 * Chain witness (vant#547).
 *
 * Round 3 found the MCP security chain (`pipeline.run -> sandbox -> vaf -> qos -> escrow`)
 * was DEAD CODE: `_executeWithSecurity` was orphaned by a refactor, every door
 * call bypassed it, and the chain ran ZERO times per tool call. The tools still
 * worked and nothing errored, so the failure was invisible. The fix re-wired
 * the chain, but the only thing keeping it wired is a test that calls the
 * chain directly - not a property of the live dispatch path.
 *
 * This module makes "the chain ran" a fact the process can state:
 *
 *   chains          every entry into `pipeline.run` / `pipeline.runChain`
 *                   (the chain executed, whatever its verdict was)
 *   toolCalls       every dispatch through the MCP door (`_executeTool`)
 *   settledCalls    dispatches that have RETURNED (not in flight)
 *   chainedCalls    settled dispatches whose call advanced the witness by >= 1
 *   unwitnessed     settledCalls - chainedCalls (derived; it must be zero)
 *
 * A call IN FLIGHT is not graded. A tool handler legitimately reads this
 * module's own verdict (the `vant_health` tool calls the deep report, which
 * reads this row), and at that moment its dispatch has started but its witness
 * delta cannot be known until it returns. Grading it would call every such
 * handler a bypass - a false positive on a working tree (measured: the
 * health-doors D5 control failed exactly that way). Only a RETURNED call is
 * evidence, so only a returned call is counted against the ratio.
 *
 * `_executeTool` asserts the delta after every call and fails closed with
 * `CHAIN_WITNESS_FAILED`. `vant health` (and `GET /health?deep=1`) reports
 * `chainedCalls / toolCalls` and fails when it is not 1:1.
 *
 * Why the assertion is `>= 1` and not `=== 1`: a tool handler may itself call
 * `pipeline.run` (a search helper does), so an honest call can advance the
 * chain more than once. A bypass advances it ZERO times, which is the only
 * shape that matters, and it is the shape this counts.
 *
 * There is deliberately no reset door. A counter an operator (or an attacker)
 * can zero is the bypass it exists to catch; a test that needs a baseline
 * reads the numbers before the action and compares deltas.
 *
 * This module requires NOTHING. `lib/health-report.js` loads it on every
 * `vant health`, and lib/mcp.js is far too heavy to pull in for four integers.
 */

'use strict';

/** Bounded key set for the by-mode buckets (the pipeline's MODES + runChain). */
const KNOWN_MODES = new Set(['public', 'private', 'remote', 'dual', 'stack', 'chain']);

const _stats = {
    chains: 0,
    toolCalls: 0,
    settledCalls: 0,
    chainedCalls: 0,
    writeCalls: 0,
    inFlight: 0,
    chainsByMode: {}
};

/** Record one entry into the chain. Called by lib/pipeline.js. */
function chainEntered(mode) {
    _stats.chains += 1;
    const key = KNOWN_MODES.has(mode) ? mode : 'other';
    _stats.chainsByMode[key] = (_stats.chainsByMode[key] || 0) + 1;
}

/** Record one MCP dispatch. `kind` is 'write' or 'read'. */
function toolCalled(kind) {
    _stats.toolCalls += 1;
    _stats.inFlight += 1;
    if (kind === 'write') _stats.writeCalls += 1;
}

/**
 * Record the witness delta measured across one RETURNED dispatch.
 *
 * One settle per dispatch, always - a refused call settles too (the chain ran
 * and threw), so the ratio measures "did the chain run", never "did the work
 * succeed". A delta that is not a finite >= 1 is the bypass shape.
 */
function toolSettled(delta) {
    _stats.settledCalls += 1;
    _stats.inFlight = Math.max(0, _stats.inFlight - 1);
    if (Number.isFinite(delta) && delta >= 1) _stats.chainedCalls += 1;
}

/** A frozen copy of the counters. */
function snapshot() {
    return Object.freeze({
        chains: _stats.chains,
        toolCalls: _stats.toolCalls,
        settledCalls: _stats.settledCalls,
        chainedCalls: _stats.chainedCalls,
        writeCalls: _stats.writeCalls,
        inFlight: _stats.inFlight,
        unwitnessed: Math.max(0, _stats.settledCalls - _stats.chainedCalls),
        chainsByMode: Object.freeze({ ..._stats.chainsByMode })
    });
}

/**
 * Grade the witness. Pure over the snapshot.
 *
 * `exact: null` means nothing has been asked yet (a fresh CLI process), which
 * is not success and not failure - there is nothing to witness. A dispatch
 * path that bypassed the chain is `fail`, because the control it bypassed is
 * the one every write relies on.
 *
 * @returns {{status: 'ok'|'fail', detail: string, exact: boolean|null, stats: object}}
 */
function verdict() {
    const s = snapshot();
    if (s.settledCalls === 0) {
        return {
            status: 'ok',
            detail: 'no MCP tool call has completed in this process yet (0/0: nothing to witness'
                + (s.inFlight > 0 ? '; ' + s.inFlight + ' in flight' : '') + ')',
            exact: null,
            stats: s
        };
    }
    if (s.chainedCalls === s.settledCalls) {
        return {
            status: 'ok',
            detail: s.chainedCalls + '/' + s.settledCalls + ' completed tool call(s) rode the security chain (1:1)',
            exact: true,
            stats: s
        };
    }
    return {
        status: 'fail',
        detail: (s.settledCalls - s.chainedCalls) + ' of ' + s.settledCalls +
            ' completed tool call(s) did not enter pipeline.run - a dispatch path bypasses the security chain',
        exact: false,
        stats: s
    };
}

module.exports = {
    SCHEMA_VERSION: 'vant.chain-witness/1',
    chainEntered,
    toolCalled,
    toolSettled,
    snapshot,
    verdict
};
