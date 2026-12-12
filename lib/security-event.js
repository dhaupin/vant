/**
 * The security event row (vant#606).
 *
 * Today the durable security trail is `lib/event-wiring.js`: a denial on the
 * bus becomes `audit.log('event-wiring:' + name, { event: name, ...payload })`.
 * That row is hash-chained and tamper-evident, and it cannot be shipped to a
 * SIEM: it has no severity, no outcome, no code, no actor, no correlation id,
 * and a payload of unbounded shape and size (whatever the emitter passed).
 *
 * This module is the ONE schema for such a row. `create()` validates and
 * returns a FROZEN row; `toJSONL()` serializes one line in a fixed key order, so
 * a shipped line is stable byte-for-byte and a parser on the other side can
 * rely on it.
 *
 * What the schema is grounded in (not invented):
 *   - the audit row itself (`lib/audit.js`): timestamp, action, data, seq, prev,
 *     hash (a 16-hex chain prefix). This row's `at` is the ISO instant, and
 *     `auditName()` returns the `action` the ledger already uses, so a row can
 *     be written through `audit.log(auditName(row), data)` with no change to the
 *     ledger.
 *   - the bus envelope: `family:verb` names (`vaf:blocked`, `secret:denied`).
 *
 * What it refuses, each with a typed code:
 *   E_SECURITY_EVENT_FIELD   an unknown field, or a missing required one, or a
 *                            value of the wrong type
 *   E_SECURITY_EVENT_VALUE   a value outside its vocabulary (severity, outcome,
 *                            actor kind, event shape, code shape)
 *   E_SECURITY_EVENT_BOUND   a detail map that cannot ship: too many keys, a
 *                            nested value, a long string, or over the byte cap
 *
 * A bounded row is the point. A SIEM line that can be 10 MB is a second denial
 * of service, so the bound is enforced at creation, not at ship time.
 *
 * THE DURABLE HALF (added for the same issue, vant#606). The schema alone does
 * not ship anything: the trail that exists is the audit LEDGER, whose rows are
 * `{timestamp, action, data, seq, prev, hash}` (lib/audit.js). Two functions
 * close that gap without touching the ledger:
 *
 *   fromAuditRow(entry)  project a ledger row onto the schema. The action must
 *                        read as a `family:verb` event (with or without the
 *                        `event-wiring:` prefix the bus writer uses), and the
 *                        chain link (seq, hash, prev) rides in `detail` as
 *                        ledgerSeq / ledgerHash / ledgerPrev. A row that cannot
 *                        be classified is REFUSED, never guessed at.
 *   toSiem(row)          flatten a row to a transport shape: dotted keys, scalar
 *                        values only, `detail` as a JSON string. `toSiemLine`
 *                        serializes one line in a fixed key order.
 *
 * Both are pure and additive: lib/audit.js is unchanged, so a ledger written
 * before this module existed still projects.
 */

'use strict';

const errors = require('./error');

const SCHEMA_VERSION = 'vant.security-event/1';

/** The severity ladder, low to high. Order matters: `max()` compares indexes. */
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];

/** Outcomes a security decision can have. `unknown` is honest, never `ok`. */
const OUTCOMES = ['allowed', 'denied', 'failed', 'error', 'unknown'];

/** Who or what acted. `unknown` covers a payload that named nobody. */
const ACTOR_KINDS = ['agent', 'node', 'operator', 'system', 'peer', 'unknown'];

/** The only top-level fields a row may carry. */
const FIELDS = ['schema', 'event', 'severity', 'at', 'actor', 'subject',
    'action', 'outcome', 'code', 'correlation', 'detail'];

/** Key order for a shipped line. A parser can rely on this; a diff can too. */
const KEY_ORDER = FIELDS.slice();

// Bounds. Each is a refusal at creation: see E_SECURITY_EVENT_BOUND.
const MAX_DETAIL_KEYS = 16;
const MAX_DETAIL_STRING = 256;
const MAX_DETAIL_BYTES = 2048;
const MAX_ID = 128;
const MAX_ACTION = 64;
const MAX_EVENT = 96;
const MAX_CODE = 48;

// `family:verb`, at least one colon. The bus uses exactly this shape.
const EVENT_RE = /^[a-z][a-z0-9-]*(?::[a-z0-9][a-z0-9-]*)+$/;
// A refusal code is the house shape: GATE_RATE_LIMIT, E_RULE, MYCELIUM_UNREACHABLE.
const CODE_RE = /^[A-Z][A-Z0-9_]{2,47}$/;
const DETAIL_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9._:@/-]+$/;

function _fail(message, code, details) {
    throw new errors.VantError(message, { code, retryable: false, details });
}

function _require(cond, message, code, details) {
    if (!cond) _fail(message, code, details);
}

function _isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function _boundedId(value, field) {
    _require(typeof value === 'string' && value.length > 0 && value.length <= MAX_ID && ID_RE.test(value),
        `security event: ${field} must be an id string (<= ${MAX_ID} chars, no spaces)`,
        'E_SECURITY_EVENT_FIELD', { field });
    return value;
}

/**
 * A principal: who acted (`actor`) or what it acted on (`subject`). Null is a
 * legal answer - a row that cannot name a principal says so, it does not guess.
 */
function _principal(value, field) {
    if (value === null || value === undefined) return null;
    _require(_isPlainObject(value), `security event: ${field} must be an object or null`,
        'E_SECURITY_EVENT_FIELD', { field });
    const extra = Object.keys(value).filter(k => k !== 'kind' && k !== 'id');
    _require(extra.length === 0, `security event: ${field} has unknown key(s): ${extra.join(', ')}`,
        'E_SECURITY_EVENT_FIELD', { field, extra });
    _require(ACTOR_KINDS.includes(value.kind),
        `security event: ${field}.kind must be one of ${ACTOR_KINDS.join('|')}`,
        'E_SECURITY_EVENT_VALUE', { field, kind: value.kind });
    return Object.freeze({ kind: value.kind, id: _boundedId(value.id, field + '.id') });
}

/**
 * The detail map MUST stay shippable: flat, few keys, short strings, and under
 * one byte cap in total. A nested object is a refusal, not a flattening - the
 * schema has no opinion about a nested shape, so it cannot promise to ship one.
 */
function _detail(value) {
    if (value === undefined || value === null) return Object.freeze({});
    _require(_isPlainObject(value), 'security event: detail must be an object',
        'E_SECURITY_EVENT_FIELD', { field: 'detail' });
    const keys = Object.keys(value);
    _require(keys.length <= MAX_DETAIL_KEYS,
        `security event: detail has ${keys.length} keys (max ${MAX_DETAIL_KEYS})`,
        'E_SECURITY_EVENT_BOUND', { keys: keys.length });
    const out = {};
    for (const k of keys) {
        _require(DETAIL_KEY_RE.test(k), `security event: detail key "${k}" is not a safe name`,
            'E_SECURITY_EVENT_VALUE', { key: k });
        const v = value[k];
        if (v === null || typeof v === 'boolean') { out[k] = v; continue; }
        if (typeof v === 'number') {
            _require(Number.isFinite(v), `security event: detail.${k} is not a finite number`,
                'E_SECURITY_EVENT_VALUE', { key: k });
            out[k] = v;
            continue;
        }
        if (typeof v === 'string') {
            _require(v.length <= MAX_DETAIL_STRING,
                `security event: detail.${k} is ${v.length} chars (max ${MAX_DETAIL_STRING})`,
                'E_SECURITY_EVENT_BOUND', { key: k, length: v.length });
            out[k] = v;
            continue;
        }
        _fail(`security event: detail.${k} must be a string, number, boolean or null (got ${Array.isArray(v) ? 'array' : typeof v})`,
            'E_SECURITY_EVENT_BOUND', { key: k });
    }
    const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
    _require(bytes <= MAX_DETAIL_BYTES,
        `security event: detail is ${bytes} bytes (max ${MAX_DETAIL_BYTES})`,
        'E_SECURITY_EVENT_BOUND', { bytes });
    return Object.freeze(out);
}

/**
 * Severity for a bus event name, by its verb. A denial is not information; a
 * provider error is not a breach. The table is deliberately small and says
 * `medium` for a verb it does not know - an unknown verb is not a quiet one.
 */
function severityFor(event) {
    const verb = String(event).split(':').pop();
    if (verb === 'blocked' || verb === 'denied' || verb === 'refused') return 'high';
    if (verb === 'revoked' || verb === 'tampered' || verb === 'quarantined') return 'critical';
    if (verb === 'failed' || verb === 'error' || verb === 'rejected' || verb === 'expired') return 'medium';
    if (verb === 'accessed' || verb === 'set' || verb === 'cleared' || verb === 'encoded' || verb === 'decoded') return 'info';
    return 'medium';
}

/** Outcome for a bus event name. `allowed` only for a verb that is a pass. */
function outcomeFor(event) {
    const verb = String(event).split(':').pop();
    if (verb === 'blocked' || verb === 'denied' || verb === 'refused' || verb === 'rejected') return 'denied';
    if (verb === 'failed' || verb === 'error') return 'failed';
    return 'unknown';
}

/**
 * Build a validated row.
 *
 * @param {object} input  the row (see FIELDS)
 * @param {object} [opts] `now` (a Date or ISO string, for a frozen clock),
 *                        `audit` (the writer, unused here - the caller writes)
 */
function create(input, opts = {}) {
    _require(_isPlainObject(input), 'security event: input must be an object',
        'E_SECURITY_EVENT_FIELD', { field: '(input)' });
    const extra = Object.keys(input).filter(k => !FIELDS.includes(k) && k !== 'schema');
    _require(extra.length === 0, `security event: unknown field(s): ${extra.join(', ')}`,
        'E_SECURITY_EVENT_FIELD', { extra });

    // `schema` is an INPUT check, not a caller choice: it is the version this
    // module writes, and it always comes back as SCHEMA_VERSION.
    if (input.schema !== undefined) {
        _require(input.schema === SCHEMA_VERSION,
            `security event: schema must be ${SCHEMA_VERSION} (got ${String(input.schema)})`,
            'E_SECURITY_EVENT_VALUE', { field: 'schema' });
    }

    const event = input.event;
    _require(typeof event === 'string' && event.length <= MAX_EVENT && EVENT_RE.test(event),
        `security event: event must be a family:verb name (<= ${MAX_EVENT} chars)`,
        'E_SECURITY_EVENT_VALUE', { field: 'event', event });

    const severity = input.severity === undefined ? severityFor(event) : input.severity;
    _require(SEVERITIES.includes(severity),
        `security event: severity must be one of ${SEVERITIES.join('|')}`,
        'E_SECURITY_EVENT_VALUE', { field: 'severity', severity });

    const outcome = input.outcome === undefined ? outcomeFor(event) : input.outcome;
    _require(OUTCOMES.includes(outcome),
        `security event: outcome must be one of ${OUTCOMES.join('|')}`,
        'E_SECURITY_EVENT_VALUE', { field: 'outcome', outcome });

    // The action defaults to the event's verb, which is what the ledger row
    // means today. It is always present on the row.
    const action = input.action === undefined ? event.split(':').pop() : input.action;
    _require(typeof action === 'string' && action.length > 0 && action.length <= MAX_ACTION,
        `security event: action must be a string (<= ${MAX_ACTION} chars)`,
        'E_SECURITY_EVENT_FIELD', { field: 'action' });

    // A refusal with no code cannot be aggregated or alerted on. Required.
    const code = input.code;
    _require(typeof code === 'string' && CODE_RE.test(code) && code.length <= MAX_CODE,
        'security event: code is required and must look like GATE_RATE_LIMIT',
        'E_SECURITY_EVENT_VALUE', { field: 'code', code });

    let at = input.at;
    if (at === undefined) {
        const now = opts.now === undefined ? new Date() : opts.now;
        at = now instanceof Date ? now.toISOString() : String(now);
    }
    _require(typeof at === 'string' && !Number.isNaN(Date.parse(at)),
        'security event: at must be an ISO-8601 timestamp',
        'E_SECURITY_EVENT_VALUE', { field: 'at', at });

    let correlation = input.correlation;
    if (correlation === undefined) correlation = null;
    if (correlation !== null) _boundedId(correlation, 'correlation');

    const row = {
        schema: SCHEMA_VERSION,
        event,
        severity,
        at,
        actor: _principal(input.actor, 'actor'),
        subject: _principal(input.subject, 'subject'),
        action,
        outcome,
        code,
        correlation,
        detail: _detail(input.detail)
    };
    return Object.freeze(row);
}

/**
 * The audit-ledger action for a row. `lib/event-wiring.js` already writes
 * `'event-wiring:' + name`; this keeps that literal in ONE place so a change is
 * a change, not a drift. `data` is the shippable half (the whole row minus the
 * ledger's own fields).
 */
function auditName(row) {
    return 'event-wiring:' + row.event;
}

/** The payload to hand `audit.log(auditName(row), auditData(row))`. */
function auditData(row) {
    const { schema, event, severity, at, actor, subject, action, outcome, code, correlation, detail } = row;
    return { schema, event, severity, at, actor, subject, action, outcome, code, correlation, detail };
}

/**
 * Map a live bus event + its payload onto a row. This is the adapter the
 * emitters need; it DERIVES what the payload cannot name and keeps the payload
 * in `detail` (bounded). A payload field the schema knows (code/actor/...) is
 * lifted; everything else lands in detail under its own key.
 */
function fromBusEvent(event, data = {}, opts = {}) {
    const payload = _isPlainObject(data) ? data : { data };
    const detail = _mergePayload(payload, {});
    return create({
        event,
        severity: payload.severity,
        outcome: payload.outcome,
        actor: payload.actor,
        subject: payload.subject,
        action: payload.action,
        code: payload.code || 'SECURITY_EVENT_UNCLASSIFIED',
        correlation: payload.correlation,
        detail
    }, opts);
}

/**
 * The payload keys the schema lifts out of a bus or ledger payload. Shared by
 * both adapters so a key can never be lifted by one and buried by the other.
 */
const KNOWN_PAYLOAD_KEYS = ['severity', 'outcome', 'actor', 'subject', 'action', 'code', 'correlation', 'detail'];

/** The prefix lib/event-wiring.js puts in front of every bus event name. */
const AUDIT_PREFIX = 'event-wiring:';

/** A ledger digest is a 16-hex prefix (lib/audit.js hashEntry). */
const LEDGER_HASH_RE = /^[0-9a-f]{16}$/;

/**
 * Bundle a payload onto a row: known keys are lifted, everything else lands in
 * `detail` under its own key, and a detail the caller passed is kept.
 */
function _mergePayload(payload, extraDetail) {
    const detail = { ...(payload.detail && _isPlainObject(payload.detail) ? payload.detail : {}) };
    for (const [k, v] of Object.entries(payload)) {
        if (KNOWN_PAYLOAD_KEYS.includes(k) || k === 'event' || k === 'timestamp') continue;
        if (detail[k] === undefined) detail[k] = v;
    }
    for (const [k, v] of Object.entries(extraDetail)) {
        // The chain link is OURS: a payload key cannot shadow it.
        if (v !== undefined) detail[k] = v;
    }
    return detail;
}

/**
 * Project a durable audit-ledger row onto the schema.
 *
 * The ledger row is `{timestamp, action, data, seq?, prev?, hash}`. Nothing is
 * invented: `at` is the row's own timestamp, `event` is its action with the
 * bus prefix removed, and the ledger's own chain fields become detail keys so a
 * shipped line still names the row it came from.
 *
 * @param {object} entry the ledger row
 * @param {object} [opts] `now` for a frozen clock (only used when the row has no
 *                        timestamp, which is a refusal - kept for symmetry)
 */
function fromAuditRow(entry, opts = {}) {
    _require(_isPlainObject(entry), 'security event: fromAuditRow needs a ledger row object',
        'E_SECURITY_EVENT_FIELD', { field: '(row)' });

    const action = entry.action;
    _require(typeof action === 'string' && action.length > 0,
        'security event: the ledger row has no action to classify',
        'E_SECURITY_EVENT_FIELD', { field: 'action' });

    const event = action.startsWith(AUDIT_PREFIX) ? action.slice(AUDIT_PREFIX.length) : action;
    _require(event.length <= MAX_EVENT && EVENT_RE.test(event),
        `security event: ledger action "${action}" is not a family:verb event name, so it cannot be classified`,
        'E_SECURITY_EVENT_VALUE', { field: 'action', action });

    const at = entry.timestamp;
    _require(typeof at === 'string' && !Number.isNaN(Date.parse(at)),
        'security event: the ledger row has no ISO-8601 timestamp',
        'E_SECURITY_EVENT_VALUE', { field: 'timestamp', at });

    const payload = entry.data === undefined || entry.data === null ? {} : entry.data;
    _require(_isPlainObject(payload), 'security event: the ledger row data must be an object',
        'E_SECURITY_EVENT_FIELD', { field: 'data' });

    // The chain link. A corrupt field is a refusal, not a coercion: a row whose
    // seq is a string is not a row this ledger wrote.
    const link = {};
    if (entry.seq !== undefined) {
        _require(Number.isInteger(entry.seq) && entry.seq >= 0,
            'security event: ledger seq must be a non-negative integer',
            'E_SECURITY_EVENT_FIELD', { field: 'seq', seq: entry.seq });
        link.ledgerSeq = entry.seq;
    }
    if (entry.hash !== undefined) {
        _require(typeof entry.hash === 'string' && LEDGER_HASH_RE.test(entry.hash),
            'security event: ledger hash must be the 16-hex chain prefix',
            'E_SECURITY_EVENT_FIELD', { field: 'hash', hash: entry.hash });
        link.ledgerHash = entry.hash;
    }
    if (entry.prev !== undefined && entry.prev !== null) {
        _require(typeof entry.prev === 'string' && LEDGER_HASH_RE.test(entry.prev),
            'security event: ledger prev must be the 16-hex chain prefix or null',
            'E_SECURITY_EVENT_FIELD', { field: 'prev', prev: entry.prev });
        link.ledgerPrev = entry.prev;
    }

    return create({
        event,
        severity: payload.severity,
        outcome: payload.outcome,
        actor: payload.actor,
        subject: payload.subject,
        action: payload.action,
        code: payload.code === undefined ? 'SECURITY_EVENT_UNCLASSIFIED' : payload.code,
        correlation: payload.correlation,
        at,
        detail: _mergePayload(payload, link)
    }, opts);
}

/**
 * The transport shape: dotted keys, scalar values only. A nested object would
 * put a parser in charge of a shape this module cannot promise, so `detail`
 * ships as a JSON string instead.
 */
const SIEM_KEY_ORDER = ['@timestamp', 'event.schema', 'event.action', 'event.verb',
    'event.outcome', 'event.severity', 'event.severity_number', 'rule.id',
    'actor.kind', 'actor.id', 'subject.kind', 'subject.id', 'correlation.id', 'detail'];

function toSiem(row) {
    const valid = create(row);
    const actor = valid.actor;
    const subject = valid.subject;
    return Object.freeze({
        '@timestamp': valid.at,
        'event.schema': SCHEMA_VERSION,
        'event.action': valid.event,
        'event.verb': valid.action,
        'event.outcome': valid.outcome,
        'event.severity': valid.severity,
        'event.severity_number': SEVERITIES.indexOf(valid.severity) + 1,
        'rule.id': valid.code,
        'actor.kind': actor ? actor.kind : null,
        'actor.id': actor ? actor.id : null,
        'subject.kind': subject ? subject.kind : null,
        'subject.id': subject ? subject.id : null,
        'correlation.id': valid.correlation,
        detail: JSON.stringify(valid.detail)
    });
}

/** One shipped transport line, in the pinned key order, newline terminated. */
function toSiemLine(row) {
    const flat = toSiem(row);
    const parts = SIEM_KEY_ORDER.map(k => JSON.stringify(k) + ':' + JSON.stringify(flat[k]));
    return '{' + parts.join(',') + '}\n';
}

/** One JSONL line in the fixed key order, newline terminated. */
function toJSONL(row) {
    const parts = KEY_ORDER.map(k => JSON.stringify(k) + ':' + JSON.stringify(row[k] === undefined ? null : row[k]));
    return '{' + parts.join(',') + '}\n';
}

/** Parse a shipped line back, and refuse anything that is not a valid row. */
function fromJSONL(line) {
    _require(typeof line === 'string' && line.length > 0, 'security event: fromJSONL needs a line',
        'E_SECURITY_EVENT_FIELD', { field: '(line)' });
    let parsed;
    try { parsed = JSON.parse(line); } catch (e) {
        _fail('security event: shipped line is not JSON: ' + e.message, 'E_SECURITY_EVENT_VALUE', { field: '(line)' });
    }
    return create(parsed);
}

module.exports = {
    SCHEMA_VERSION,
    SEVERITIES,
    OUTCOMES,
    ACTOR_KINDS,
    FIELDS,
    KEY_ORDER,
    SIEM_KEY_ORDER,
    BOUNDS: Object.freeze({
        MAX_DETAIL_KEYS,
        MAX_DETAIL_STRING,
        MAX_DETAIL_BYTES,
        MAX_ID,
        MAX_ACTION,
        MAX_EVENT,
        MAX_CODE
    }),
    create,
    fromBusEvent,
    fromAuditRow,
    toJSONL,
    fromJSONL,
    toSiem,
    toSiemLine,
    auditName,
    auditData,
    severityFor,
    outcomeFor
};
