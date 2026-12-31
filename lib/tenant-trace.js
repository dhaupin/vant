'use strict';

/**
 * (T1275) A TENANT REFUSAL IS EVIDENCE, NOT ONLY A USER MESSAGE.
 *
 * Measured on the 0.8.6 artifact: a guest refused for crossing tenants got a
 * good sentence (`channel "c-org2" belongs to another tenant`), and the
 * OPERATOR got nothing - no log line, no audit row, anywhere. A device probing
 * other tenants is exactly the event an operator needs to see, and the only
 * trace in the tree (the traveler's RLS refusal) logs a fully redacted line:
 * `[REDACTED] outside team:[REDACTED]`, so it names neither the actor nor the
 * container.
 *
 * One call per refusal, three facts, no secrets:
 *   - WHO   - `guest:<id>`, `agent:<id>`, or `operator` (never a token);
 *   - WHERE - the container the rule is about (`org:`/`dept:`/`team:` id, or a
 *     brain-relative path for a scope refusal);
 *   - WHICH - the rule that refused it, by name.
 *
 * The audit row is best effort and never throws: a refusal must still be a
 * refusal when the ledger cannot be written, and the operator line goes to
 * stderr (the data channel on stdout stays clean - the round-57 law).
 */

const MAX_FIELD = 160;

// A trace is EVIDENCE, so it must be safe to read and safe to ship: a detail
// string is caller-influenced (a channel name, a path, a handler's message) and
// could quote a credential. Every field is redacted before it is clipped, so a
// token can never reach the operator line, the audit row or the bus event.
const TOKEN_SHAPES = [
    /vguest_[A-Za-z0-9_]+/g,
    /vopcap_[A-Za-z0-9_]+/g,
    /vant_[A-Za-z0-9]{8,}/g,
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,})\b/g
];

function _redact(value) {
    let out = String(value);
    for (const re of TOKEN_SHAPES) out = out.replace(re, '[REDACTED]');
    return out;
}

function _clip(value) {
    const raw = typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value));
    const s = _redact(raw);
    return s.length > MAX_FIELD ? s.slice(0, MAX_FIELD - 1) + '…' : s;
}

/**
 * A human-readable actor label for a request context, never a credential.
 *
 * @param {{guest?: object, verifiedCtx?: object}} store - the request ALS store
 * @returns {string}
 */
function actorLabel(store) {
    const s = store || {};
    if (s.guest && s.guest.id) return 'guest:' + _clip(String(s.guest.id));
    if (s.verifiedCtx && s.verifiedCtx.userId) return String(s.verifiedCtx.userId);
    if (s.verifiedCtx && s.verifiedCtx.agentId) return 'agent:' + _clip(String(s.verifiedCtx.agentId));
    return 'operator';
}

/**
 * Record ONE tenant refusal: an operator line, an audit row, a bus event.
 *
 * @param {{rule: string, actor: string, container: string, tool?: string,
 *          code?: string, detail?: string}} input
 * @returns {{traced: boolean, audited: boolean, line: string}}
 */
function traceTenantRefusal(input) {
    const i = input || {};
    const rule = _clip(i.rule || 'tenant');
    const actor = _clip(i.actor || 'unknown');
    const container = _clip(i.container || 'unscoped');
    const tool = i.tool ? _clip(String(i.tool)) : null;
    const code = i.code ? _clip(String(i.code)) : null;
    const line = '[tenant] refused ' + rule + ' — actor=' + actor + ' container=' + container +
        (tool ? ' tool=' + tool : '') + (code ? ' code=' + code : '');

    try { process.stderr.write(line + '\n'); } catch (_e) { /* a closed stderr is not a refusal */ }

    let audited = false;
    try {
        const audit = require('./audit');
        if (audit && typeof audit.log === 'function') {
            audit.log('security:tenant_refused', {
                rule,
                actor,
                container,
                tool,
                code,
                detail: i.detail ? _clip(String(i.detail)) : null
            });
            audited = true;
        }
    } catch (e) {
        // The operator still gets the line; the row's absence is stated, never
        // silent (an unrecorded refusal is the finding this module closes).
        try { process.stderr.write('[tenant] audit row refused: ' + _clip(String((e && e.code) || 'unknown')) + '\n'); } catch (_e) { /* ignore */ }
    }

    try {
        const event = require('./event');
        if (event && typeof event.emit === 'function') {
            event.emit('security:tenant:refused', { rule, actor, container, tool, code });
        }
    } catch (_e) { /* the bus is observability, not the control */ }

    return { traced: true, audited, line };
}

module.exports = { traceTenantRefusal, actorLabel };
