/**
 * Posture metrics (vant#610).
 *
 * Today every gate refuses with a typed code and `lib/audit.js` records the
 * row, but nothing aggregates: "how many capability refusals this week, by
 * code" needs a hand-written script. This module answers it from the ONE
 * durable source that exists - the hash-chained audit ledger - and nothing
 * else. There is no invented log and no second trail to keep in sync.
 *
 * Two shapes, both pure over rows so a test can pin them:
 *   aggregate(rows, opts)   counts by code, by module, by actor, plus the
 *                           chain-witness ratio and a verdict
 *   renderPrometheus(report) the same numbers as text exposition
 *
 * The verdict is the point of the issue. A window with ZERO refusals is NOT
 * success: a gate that stops refusing is a gate that stopped running (the
 * round-3 dead-code class), so it is `suspicious`. A window with no rows at
 * all is `blind`, which is also not success.
 *
 * Label values are BOUNDED. A Prometheus label taken from user input is a
 * metric bomb: every distinct actor mints a new time series. `aggregate()`
 * keeps at most MAX_ACTOR_LABELS / MAX_MODULE_LABELS / MAX_CODE_LABELS and
 * folds the rest into a single `other` bucket, and drops a value that is not a
 * safe label into `invalid`. A code is a bounded vocabulary by construction
 * (the house shape), but the cap applies to it too - nobody gets an exemption.
 *
 * The HTTP endpoint is deliberately NOT here. `renderPrometheus()` returns
 * text; exposing it on `/metrics` is an operator decision (off by default,
 * loopback only), documented in docs/operations/posture-metrics.md.
 */

'use strict';

const errors = require('./error');

const SCHEMA_VERSION = 'vant.posture-metrics/1';

/** Label caps. The +1 for `other` (and `invalid`) is why the bound is exact. */
const MAX_CODE_LABELS = 40;
const MAX_MODULE_LABELS = 20;
const MAX_ACTOR_LABELS = 20;

/** A refusal code is the house shape: GATE_RATE_LIMIT, E_RULE, MYCELIUM_UNREACHABLE. */
const CODE_RE = /^[A-Z][A-Z0-9_]{2,47}$/;

/**
 * Action names that ARE a refusal even without a `data.code`. Derived from the
 * shapes this tree actually writes (`vaf:blocked`, `grant:revoke`,
 * `grant:ledger-corrupt`, `escrow:budget:malformed`), not from a wish list.
 */
const REFUSAL_ACTION_RE = /(?:^|[:_.-])(blocked|denied|refused|rejected|revokes?|revoked|malformed|corrupt|forbidden|unauthori[sz]ed|denials?)(?:$|[:_.-])/i;

/** A safe Prometheus label value: no quotes, no newlines, bounded length. */
const LABEL_RE = /^[A-Za-z0-9._:@/-]{1,64}$/;

const WINDOW_RE = /^(\d{1,6})([smhd])$/;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };

function _fail(message, code, details) {
    throw new errors.VantError(message, { code, retryable: false, details });
}

/**
 * Parse a window spec into an absolute range.
 *
 * Accepts `7d`, `24h`, `30m`, `90s`, or an ISO-8601 instant. `now` is
 * injectable so the test is not a clock test.
 *
 * @param {string} spec
 * @param {Date|string|number} [now]
 * @returns {{spec:string, since:string, until:string, seconds:number}}
 */
function parseWindow(spec, now) {
    const until = now === undefined ? new Date() : (now instanceof Date ? now : new Date(now));
    if (Number.isNaN(until.getTime())) {
        _fail('posture metrics: now is not a valid instant', 'E_METRICS_WINDOW', { now: String(now) });
    }
    const days = String(spec === undefined || spec === null ? '' : spec).trim();
    if (!days) {
        _fail('posture metrics: a window is required (7d, 24h, 30m, 90s, or an ISO instant)',
            'E_METRICS_WINDOW', { spec: String(spec) });
    }
    const m = WINDOW_RE.exec(days);
    let sinceMs;
    let seconds;
    if (m) {
        seconds = Number(m[1]) * UNIT_SECONDS[m[2]];
        if (!(seconds > 0)) {
            _fail(`posture metrics: window "${days}" is not a positive duration`,
                'E_METRICS_WINDOW', { spec: days });
        }
        sinceMs = until.getTime() - seconds * 1000;
    } else {
        sinceMs = Date.parse(days);
        if (Number.isNaN(sinceMs)) {
            _fail(`posture metrics: window "${days}" is neither Nd/Nh/Nm/Ns nor an ISO instant`,
                'E_METRICS_WINDOW', { spec: days });
        }
        seconds = Math.max(0, Math.round((until.getTime() - sinceMs) / 1000));
        // (round 355, T1077) The duration form refuses "0d" as "not a positive
        // duration"; the ISO form accepted an instant at or after `until` and
        // silently reported a zero-length window, so `--since 9999-01-01` (a
        // typo, or a clock-skewed instant) produced an empty report whose
        // verdict read "a control that stopped running" instead of a refusal.
        if (!(seconds > 0)) {
            _fail(`posture metrics: window "${days}" ends at or after the report instant (${until.toISOString()}) - an empty window measures nothing`,
                'E_METRICS_WINDOW', { spec: days, until: until.toISOString() });
        }
    }
    return Object.freeze({
        spec: days,
        since: new Date(sinceMs).toISOString(),
        until: until.toISOString(),
        seconds
    });
}

/** A non-empty safe label, or the marker the caller asked for. */
function _label(value, fallback) {
    if (typeof value !== 'string' || value.length === 0) return fallback;
    return LABEL_RE.test(value) ? value : 'invalid';
}

/**
 * Classify one ledger row. Never throws: a row this module cannot read is
 * `malformed`, and it stays visible in the counts instead of disappearing.
 */
function classify(row) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return { malformed: true, refusal: false, code: null, module: null, actor: null };
    }
    const action = typeof row.action === 'string' ? row.action : null;
    if (!action) return { malformed: true, refusal: false, code: null, module: null, actor: null };
    const data = row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
    const rawCode = typeof data.code === 'string' && CODE_RE.test(data.code) ? data.code : null;
    const refusal = !!rawCode || REFUSAL_ACTION_RE.test(action);
    return {
        malformed: false,
        refusal,
        code: refusal ? (rawCode || 'UNCODED') : null,
        module: _label(data.module, null) || _label(data.moduleName, null) || _label(data.site, null) ||
            _label(action.split(':')[0], 'unknown'),
        actor: _label(data.actor, null) || _label(data.agent, null) || _label(data.user, null) ||
            _label(data.by, null) || 'unknown',
        action
    };
}

/** Add one key to a bucket map, folding past `cap` into `other`. */
function _bump(map, key, cap) {
    if (Object.prototype.hasOwnProperty.call(map, key)) { map[key] += 1; return map; }
    const distinct = Object.keys(map).filter(k => k !== 'other' && k !== 'invalid').length;
    const folded = (key === 'other' || key === 'invalid' || distinct < cap) ? key : 'other';
    map[folded] = (map[folded] || 0) + 1;
    return map;
}

function _sorted(map) {
    const out = {};
    for (const k of Object.keys(map).sort((a, b) => (map[b] - map[a]) || a.localeCompare(b))) out[k] = map[k];
    return Object.freeze(out);
}

/**
 * The chain-witness ratio over the rows in the window: what fraction of rows
 * carry a 16-hex digest, and what fraction name a predecessor. A ratio below 1
 * is not an error - it is evidence, and it is reported as such.
 */
function chainWitness(rows) {
    let hashed = 0;
    let chained = 0;
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        if (typeof row.hash === 'string' && /^[0-9a-f]{16}$/.test(row.hash)) hashed += 1;
        if (Number.isFinite(row.seq) && typeof row.prev === 'string') chained += 1;
    }
    return Object.freeze({
        rows: rows.length,
        hashed,
        chained,
        ratio: rows.length ? hashed / rows.length : 0
    });
}

/**
 * Aggregate rows into a report.
 *
 * @param {Array<object>} rows  ledger entries: {timestamp, action, data, seq, prev, hash}
 * @param {object} opts         `window` (a parsed window), `spec` (shorthand)
 * @returns {object} frozen report (the `--json` shape)
 */
function aggregate(rows, opts = {}) {
    if (!Array.isArray(rows)) {
        _fail('posture metrics: rows must be an array', 'E_METRICS_FIELD', { field: 'rows' });
    }
    const window = opts.window || parseWindow(opts.since || '7d', opts.now);
    const untilMs = Date.parse(window.until);
    const sinceMs = Date.parse(window.since);

    const byCode = {};
    const byModule = {};
    const byActor = {};
    let inWindow = 0;
    let refusals = 0;
    let malformed = 0;
    let undated = 0;

    for (const row of rows) {
        const c = classify(row);
        const at = row && typeof row === 'object' ? Date.parse(row.timestamp) : NaN;
        // An unreadable row is `malformed` wherever it sits, and an undated row
        // cannot be placed in a window: both stay visible instead of being
        // renamed into a window they cannot justify.
        if (c.malformed) { malformed += 1; continue; }
        if (Number.isNaN(at)) { undated += 1; continue; }
        if (at < sinceMs || at > untilMs) continue;
        inWindow += 1;
        if (!c.refusal) continue;
        refusals += 1;
        _bump(byCode, c.code, MAX_CODE_LABELS);
        _bump(byModule, c.module, MAX_MODULE_LABELS);
        _bump(byActor, c.actor, MAX_ACTOR_LABELS);
    }

    // The verdict. Zero refusals over a window that HAS rows is a control that
    // stopped running; zero rows is a blind window. Neither is success.
    let verdict;
    if (inWindow === 0) verdict = 'blind';
    else if (refusals === 0) verdict = 'suspicious';
    else verdict = 'live';

    return Object.freeze({
        schema: SCHEMA_VERSION,
        window: Object.freeze({ spec: window.spec, since: window.since, until: window.until, seconds: window.seconds }),
        rows: inWindow,
        undated,
        malformed,
        refusals,
        verdict,
        suspicious: verdict !== 'live',
        byCode: _sorted(byCode),
        byModule: _sorted(byModule),
        byActor: _sorted(byActor),
        caps: Object.freeze({ code: MAX_CODE_LABELS, module: MAX_MODULE_LABELS, actor: MAX_ACTOR_LABELS }),
        chain: chainWitness(rows.filter(r => r && typeof r === 'object' &&
            !Number.isNaN(Date.parse(r.timestamp)) &&
            Date.parse(r.timestamp) >= sinceMs && Date.parse(r.timestamp) <= untilMs))
    });
}

/** Escape a Prometheus label value: backslash, quote, newline. */
function _esc(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** One counter line. The label value came through `_label` and the caps. */
function _counter(name, help, labelName, buckets) {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
    for (const [k, v] of Object.entries(buckets)) {
        lines.push(`${name}{${labelName}="${_esc(k)}"} ${v}`);
    }
    if (Object.keys(buckets).length === 0) lines.push(`${name} 0`);
    return lines.join('\n');
}

/**
 * Prometheus text exposition (0.0.4 format) for a report from `aggregate()`.
 *
 * No frame labels come from the rows: every label is a bucket key that passed
 * `_label()` and a cap, and every value is escaped. Wiring this to an HTTP
 * route is an operator decision - see the docs.
 */
function renderPrometheus(report) {
    if (!report || typeof report !== 'object' || !report.window) {
        _fail('posture metrics: renderPrometheus needs a report from aggregate()',
            'E_METRICS_FIELD', { field: 'report' });
    }
    const gauges = [
        ['vant_security_window_seconds', 'Length of the measured window in seconds.', report.window.seconds],
        ['vant_security_rows_total', 'Audit rows inside the window.', report.rows],
        ['vant_security_refusals_total', 'Refusals inside the window.', report.refusals],
        ['vant_security_chain_witness_ratio', 'Fraction of window rows carrying a chain digest.', report.chain.ratio],
        ['vant_security_posture_suspicious', '1 when the window is suspicious or blind (zero refusals is not success).', report.suspicious ? 1 : 0]
    ].map(([name, help, value]) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`].join('\n'));

    return [
        '# posture: ' + report.schema + ' window=' + report.window.spec +
            ' since=' + report.window.since + ' until=' + report.window.until +
            ' verdict=' + report.verdict,
        _counter('vant_security_refusal_code_total', 'Refusals by code (uncoded rows are a code, not a hole).', 'code', report.byCode),
        _counter('vant_security_refusal_module_total', 'Refusals by module.', 'module', report.byModule),
        _counter('vant_security_refusal_actor_total', 'Refusals by actor (bounded label set).', 'actor', report.byActor),
        ...gauges
    ].join('\n') + '\n';
}

module.exports = {
    SCHEMA_VERSION,
    MAX_CODE_LABELS,
    MAX_MODULE_LABELS,
    MAX_ACTOR_LABELS,
    REFUSAL_ACTION_RE,
    parseWindow,
    classify,
    chainWitness,
    aggregate,
    renderPrometheus
};
