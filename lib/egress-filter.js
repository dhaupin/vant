/**
 * Egress filter for outbound model requests (vant#584)
 *
 * THE GAP: every redaction in this tree runs INBOUND. `lib/connectors/{s3,github,remote}.js`
 * blank fields on the way back; nothing looks at the bytes on the way OUT. An agent
 * that reads `config.ini`, a brain file or an env dump and then summarises it hands
 * whatever it read to a third-party model endpoint, and no layer notices. The brain
 * is the operator's own context; `secrets/` is where the keys live. This is the most
 * likely real-world leak in an agent OS, and it needs no attacker: a plausible request
 * ("summarise the config") is enough.
 *
 * THE RULE: the filter asks a closed question of the assembled REQUEST BODY, before
 * `fetch` is called, not of a log after it. Three verdicts, one per provider:
 *
 *   allow   send unchanged (deliberate opt-out; the audit row still records nothing
 *           because nothing was inspected)
 *   redact  send with each matched span replaced by `[REDACTED:<category>]` (DEFAULT)
 *   block   refuse the call typed (`E_EGRESS_BLOCKED`) when a KNOWN credential shape
 *           matched; a heuristic-only match (entropy, home path) is redacted instead
 *
 * Why the default is `redact`, not `allow`: a filter that must be switched on protects
 * only the operators who already know they need it. Why it is not `block`: a false
 * positive that refuses an embedding call would turn a privacy guard into an outage,
 * and the redacted body is still a useful embedding input.
 *
 * ASSIGNMENT SHAPE. `secret-assign` is a shape rule, not a spelling: the key may
 * be quoted (a JSON key always is), the value may be quoted (JSON/YAML) or bare
 * (ini/env), and a bare value must carry a digit - without quotes a long
 * identifier (`process.env.GITHUB_TOKEN`) is indistinguishable from a literal, so
 * it is not a finding. A KNOWN shape always outranks an assignment it overlaps:
 * `github_token = ghp_...` files under `github-token`, never `secret-assign`,
 * and the redacted text keeps the token's own category marker.
 *
 * SHAPE DETECTION, and the reason the table is copied:
 *   `scripts/scan-leaks.js` owns the repo-scan patterns. The install graph forbids a
 *   shipped module from requiring `scripts/` (tests/install-graph.test.js G1), so the
 *   table below is a copy, and `tests/egress-filter.test.js` pins the two together:
 *   every FAIL-severity id in the scanner must exist here. Drift is a red pin, not a
 *   silent divergence.
 *
 * ENTROPY BUDGET (the documented false-positive cost):
 *   A candidate must be 32+ chars of `[A-Za-z0-9+/=_-]`, mix at least two of
 *   lower/upper/digit, and score >= 4.2 bits/char. Hex (max 4.0) and normal prose
 *   (spaces break the candidate) cannot reach the threshold, so sha256 content
 *   addresses and long paths survive. Random base64 API keys and bearer tokens
 *   score ~5.5-6.0 and are caught. The cost: an opaque base64 identifier that is
 *   NOT a secret (a nonce, a base64 document fragment) is redacted too. That is
 *   accepted: a redacted embedding of a nonce is still correct for similarity, and
 *   the alternative is shipping a nonce-shaped secret.
 *   Entropy findings are always `warn`: they redact, they never block.
 *
 * WHAT THIS IS NOT: a guarantee that every secret is caught. It is a known-shape
 * filter plus a heuristic. A secret with no recognizable shape and low entropy (a
 * short password pasted into prose) passes. The remaining seams are named in the
 * issue and in the module's report, not papered over.
 *
 * Pure with one seam: `_record()` writes an audit row (provider, action, mode,
 * per-category counts, total) and NEVER the matched value or its length. Inject a
 * sink with `setAuditSink()` in a host that has no ledger; `audit: false` skips the
 * write. A filter failure never crashes a request: an internal error returns the
 * input unchanged with `action: 'error'` and an audited `filterError` flag.
 */

'use strict';

const errors = require('./error');

const SCHEMA = 'vant.egress/1';

/** The closed verdict set. A value outside it resolves to the default. */
const MODES = Object.freeze(['allow', 'redact', 'block']);

/** Safe default: a typo in the knob must not disable the filter. */
const DEFAULT_MODE = 'redact';

const BLOCK_CODE = errors.CODES.E_EGRESS_BLOCKED;

/** Bounds on the body walk: a request body deeper or larger than this is not one. */
const MAX_DEPTH = 12;
const MAX_NODES = 20000;

const REDACTION = '[REDACTED:';

/**
 * The pattern table (copy of scripts/scan-leaks.js, see the header).
 *
 * `severity: 'fail'` means a KNOWN credential shape, so `block` refuses it.
 * `severity: 'warn'` means a possible leak (an assignment, a home path), so it is
 * redacted but never refused: a block on a shape that common would refuse honest work.
 */
const PATTERNS = Object.freeze([
    // A header CONSTANT is not a key: require a base64 body line (needsBody).
    // The `m` flag is the one deviation from the scanner's copy: the scanner reads
    // a file line by line, this filter sees the whole request body, so `$` must
    // mean end-of-line rather than end-of-string.
    { id: 'private-key-block', severity: 'fail', needsBody: true, re: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----$/m },
    { id: 'aws-access-key', severity: 'fail', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { id: 'github-token', severity: 'fail', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
    { id: 'slack-token', severity: 'fail', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
    { id: 'google-api-key', severity: 'fail', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
    // (T1058) The three shapes lib/stone-secrets.js already refuses at seal time
    // and this table never learned: a provider key, an npm token and a Bearer
    // credential. An embed request carrying one egressed unmasked while the
    // stone scan called the same bytes a credential.
    { id: 'provider-key', severity: 'fail', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
    { id: 'npm-token', severity: 'fail', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
    { id: 'bearer-token', severity: 'fail', re: /\bBearer\s+[A-Za-z0-9._~+/-]{40,}=*/ },
    // A JWT is a bearer credential in three dot-separated base64url segments.
    // None of the three tables had it, and the entropy heuristic misses it when
    // every segment is short - which is exactly a small session token.
    { id: 'jwt', severity: 'fail', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
    { id: 'secret-assign', severity: 'warn', re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)\b["']?\s*[:=]\s*(?:["'][A-Za-z0-9_\-.\/+=&%#@!]{16,}["']|(?=[A-Za-z0-9_\-.\/+=&%#@!]*\d)[A-Za-z0-9_\-.\/+=&%#@!]{16,})/i },
    { id: 'home-path', severity: 'warn', re: /(^|[\s'"`])(\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/)/ }
]);

/** The entropy heuristic (see the budget in the header). */
const ENTROPY = Object.freeze({
    id: 'high-entropy-token',
    severity: 'warn',
    candidate: /[A-Za-z0-9+/=_-]{32,}/g,
    minBitsPerChar: 4.2
});

/** Placeholders and env reads are not leaks (same rule as the scanner). */
const PLACEHOLDER = /(example|placeholder|dummy|sample|your[-_]?|xxx+|<[a-z-]+>|\.\.\.|redacted|changeme|test[-_]?token|fake)/i;

const PATTERN_IDS = Object.freeze(PATTERNS.map((p) => p.id).concat([ENTROPY.id]));

// --------------------------------------------------------------- the audit seam
let _sink = null;

/**
 * Route recorded rows somewhere else (a host without a ledger, a test).
 * Pass null to restore `lib/audit`.
 */
function setAuditSink(fn) {
    _sink = typeof fn === 'function' ? fn : null;
}

function _record(row) {
    try {
        if (_sink) { _sink(row); return; }
        const audit = require('./audit');
        if (audit && typeof audit.log === 'function') audit.log('egress:filtered', row);
    } catch (_e) {
        // An audit row is evidence, not the request. A ledger lock timeout must
        // not turn a redaction into an exception on the wire.
    }
}

// ------------------------------------------------------------------- the modes
function _normalize(value) {
    const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
    // Off/none are spellings an operator will reach for; both mean "no filtering"
    // only if they SAY so. Anything unrecognized (a typo) takes the safe default.
    if (mode === 'off' || mode === 'none' || mode === 'false') return 'allow';
    if (MODES.includes(mode)) return mode;
    return DEFAULT_MODE;
}

/**
 * Resolve the verdict for one provider.
 * Precedence: explicit override, then `VANT_EGRESS_MODE`, then `egress.<provider>`
 * then `egress.mode` in config, then the default. `egress.mode` is the global
 * key `vant config egress <mode>` writes; the per-provider key wins over it.
 */
function mode(provider, override) {
    if (override !== undefined && override !== null && override !== '') return _normalize(override);
    if (process.env.VANT_EGRESS_MODE) return _normalize(process.env.VANT_EGRESS_MODE);
    try {
        const config = require('./config');
        if (provider) {
            const configured = config.get('egress.' + provider, null);
            if (configured !== null && configured !== undefined) return _normalize(configured);
        }
        const global = config.get('egress.mode', null);
        if (global !== null && global !== undefined) return _normalize(global);
    } catch (_e) {
        // No config module (a bare embedder in a test): the default holds.
    }
    return DEFAULT_MODE;
}

// ----------------------------------------------------------------- the scanner
function _shannon(text) {
    const counts = Object.create(null);
    for (const ch of text) counts[ch] = (counts[ch] || 0) + 1;
    const len = text.length;
    let bits = 0;
    for (const ch of Object.keys(counts)) {
        const p = counts[ch] / len;
        bits -= p * Math.log2(p);
    }
    return bits;
}

function _mixedClasses(text) {
    let classes = 0;
    if (/[a-z]/.test(text)) classes++;
    if (/[A-Z]/.test(text)) classes++;
    if (/[0-9]/.test(text)) classes++;
    return classes;
}

/**
 * Resolve overlapping spans by PRECEDENCE, then position.
 *
 * A `fail` pattern names a credential by its own grammar; a `warn` pattern (an
 * assignment, a home path) is a guess about context; the entropy heuristic is a
 * guess about statistics. When they overlap they must not be settled by whoever
 * starts first:
 *   - `github_token = ghp_...` files under `github-token`, never `secret-assign`
 *     (the assignment span would leave `github_` in the redacted text and file
 *     the finding under the weaker category);
 *   - `OPENAI_API_KEY=<token>` files under `secret-assign`, not `high-entropy-token`
 *     (the entropy candidate starts at the `=` and swallows the key name, so the
 *     redacted text would lose the one word that says what was removed).
 */
function _resolveOverlaps(raw) {
    const rank = (f) => (f.severity === 'fail' ? 0 : (f.id === ENTROPY.id ? 2 : 1));
    const byStart = (a, b) => (a.start - b.start) || (b.end - a.end);
    const kept = [];
    for (const f of raw.slice().sort((a, b) => (rank(a) - rank(b)) || byStart(a, b))) {
        if (kept.some((k) => f.start < k.end && k.start < f.end)) continue;
        kept.push(f);
    }
    return kept.sort(byStart);
}

/**
 * Collect every match in `text` as non-overlapping spans.
 * Returns `{ findings, total, blocking }`; no values leave this function's caller
 * except through the redacted text.
 */
function _scan(text) {
    const raw = [];

    for (const pattern of PATTERNS) {
        const re = new RegExp(pattern.re.source, pattern.re.flags.includes('g') ? pattern.re.flags : pattern.re.flags + 'g');
        let match;
        while ((match = re.exec(text)) !== null) {
            const value = match[0];
            if (value.length === 0) { re.lastIndex++; continue; }
            if (PLACEHOLDER.test(value)) continue;
            if (pattern.needsBody) {
                const after = text.slice(match.index, Math.min(text.length, match.index + 400));
                if (!/[A-Za-z0-9+/=]{40,}/.test(after)) continue;
            }
            raw.push({ id: pattern.id, severity: pattern.severity, start: match.index, end: match.index + value.length });
        }
    }

    // The entropy heuristic runs on the whole text, so a token inside a JSON
    // string is found by the same pass.
    ENTROPY.candidate.lastIndex = 0;
    let candidate;
    while ((candidate = ENTROPY.candidate.exec(text)) !== null) {
        const value = candidate[0];
        if (PLACEHOLDER.test(value)) continue;
        if (_mixedClasses(value) < 2) continue;
        if (_shannon(value) < ENTROPY.minBitsPerChar) continue;
        raw.push({ id: ENTROPY.id, severity: ENTROPY.severity, start: candidate.index, end: candidate.index + value.length });
    }

    if (raw.length === 0) return { findings: [], total: 0, blocking: false };

    const findings = _resolveOverlaps(raw);

    return {
        findings,
        total: findings.length,
        blocking: findings.some((f) => f.severity === 'fail')
    };
}

function _redactSpans(text, findings) {
    let out = '';
    let cursor = 0;
    for (const f of findings) {
        out += text.slice(cursor, f.start) + REDACTION + f.id + ']';
        cursor = f.end;
    }
    return out + text.slice(cursor);
}

function _categories(findings) {
    const counts = Object.create(null);
    for (const f of findings) counts[f.id] = (counts[f.id] || 0) + 1;
    return Object.keys(counts).sort().map((id) => ({ id, count: counts[id] }));
}

function _row(opts, resolved, action, categories, total, extra) {
    return Object.assign({
        provider: opts.provider ? String(opts.provider) : null,
        action: opts.action ? String(opts.action) : null,
        mode: resolved,
        outcome: action,
        // Counts only. Never the value, never its length: a length can identify
        // a key as surely as the key itself.
        categories,
        total
    }, extra || {});
}

function _empty(text, action) {
    return { text, action, matches: [], total: 0, categories: [], schema: SCHEMA };
}

/**
 * Filter one string.
 *
 * @param {string} text
 * @param {object} [opts] - `{provider, action, mode, audit}`
 * @returns {{text: string, action: string, matches: Array, total: number, categories: Array, schema: string}}
 * @throws {VantError} `E_EGRESS_BLOCKED` in block mode when a known credential matched
 */
function filterText(text, opts = {}) {
    if (typeof text !== 'string' || text.length === 0) return _empty(text, 'allow');
    const resolved = mode(opts.provider, opts.mode);
    if (resolved === 'allow') return _empty(text, 'allow');

    let scan;
    try {
        scan = _scan(text);
    } catch (e) {
        // A filter failure is a bug in this file, not in the caller's request.
        // Fail open but say so, so the gate sees it instead of an outage.
        if (opts.audit !== false) _record(_row(opts, resolved, 'error', [], 0, { filterError: true }));
        return Object.assign(_empty(text, 'error'), { filterError: true });
    }

    if (scan.total === 0) return _empty(text, 'allow');

    const categories = _categories(scan.findings);
    const blocking = resolved === 'block' && scan.blocking;
    const action = blocking ? 'block' : 'redact';
    if (opts.audit !== false) _record(_row(opts, resolved, action, categories, scan.total));

    if (blocking) {
        const names = categories.map((c) => c.id).join(', ');
        throw new errors.VantError(
            'egress: refused an outbound request carrying a credential (' + names + ') for ' + (opts.provider || 'provider'),
            {
                code: BLOCK_CODE,
                retryable: false,
                details: _row(opts, resolved, action, categories, scan.total)
            }
        );
    }

    return {
        text: _redactSpans(text, scan.findings),
        action: 'redact',
        matches: categories,
        total: scan.total,
        categories,
        schema: SCHEMA
    };
}

/**
 * Filter every string value in a request body (the shape the provider transport sends).
 *
 * Walks arrays and plain objects with a depth and node bound, leaves Buffers,
 * Dates and non-strings untouched. The block verdict is raised BEFORE the
 * caller builds the body, so nothing leaves the process.
 *
 * @param {*} body
 * @param {object} [opts] - `{provider, action, mode, audit}`
 */
function filterBody(body, opts = {}) {
    const resolved = mode(opts.provider, opts.mode);
    if (resolved === 'allow') return Object.assign(_empty(body, 'allow'), { body });

    const findings = [];
    let nodes = 0;
    let error = false;

    const walk = (value, depth) => {
        if (typeof value === 'string') {
            // One aggregated row per request, not one per string.
            const result = _applyString(value);
            findings.push(...result.findings);
            if (result.error) error = true;
            return result.text;
        }
        if (depth >= MAX_DEPTH || nodes >= MAX_NODES) return value;
        if (Buffer.isBuffer(value)) return value;
        if (Array.isArray(value)) {
            nodes++;
            return value.map((item) => walk(item, depth + 1));
        }
        if (value && typeof value === 'object') {
            if (value instanceof Date) return value;
            nodes++;
            const out = {};
            for (const key of Object.keys(value)) out[key] = walk(value[key], depth + 1);
            return out;
        }
        return value;
    };

    const out = walk(body, 0);
    const categories = _categories(findings);
    const blocking = resolved === 'block' && findings.some((f) => f.severity === 'fail');
    const action = blocking ? 'block' : (findings.length ? 'redact' : (error ? 'error' : 'allow'));

    if (opts.audit !== false && (findings.length || error)) {
        _record(_row(opts, resolved, action, categories, findings.length, error ? { filterError: true } : null));
    }

    if (blocking) {
        const names = categories.map((c) => c.id).join(', ');
        throw new errors.VantError(
            'egress: refused an outbound request carrying a credential (' + names + ') for ' + (opts.provider || 'provider'),
            {
                code: BLOCK_CODE,
                retryable: false,
                details: _row(opts, resolved, action, categories, findings.length)
            }
        );
    }

    return {
        body: out,
        text: out,
        action,
        matches: categories,
        total: findings.length,
        categories,
        schema: SCHEMA,
        filterError: error || undefined
    };
}

/** Filter one string without recording; the body walk aggregates the rows. */
function _applyString(text) {
    if (text.length === 0) return { text, findings: [] };
    let scan;
    try {
        scan = _scan(text);
    } catch (_e) {
        return { text, findings: [], error: true };
    }
    if (scan.total === 0) return { text, findings: [] };
    return { text: _redactSpans(text, scan.findings), findings: scan.findings };
}

/** Scan without redacting or recording (a diagnostic surface). */
function scan(text) {
    if (typeof text !== 'string' || text.length === 0) return { matches: [], total: 0, categories: [], schema: SCHEMA };
    const result = _scan(text);
    return {
        matches: result.findings.map((f) => ({ id: f.id, severity: f.severity, start: f.start, end: f.end })),
        total: result.total,
        blocking: result.blocking,
        categories: _categories(result.findings),
        schema: SCHEMA
    };
}

/** Data-only description for a CLI or a health report. */
function describe() {
    return {
        schema: SCHEMA,
        modes: MODES.slice(),
        defaultMode: DEFAULT_MODE,
        blockCode: BLOCK_CODE,
        patterns: PATTERNS.map((p) => ({ id: p.id, severity: p.severity })),
        entropy: { id: ENTROPY.id, severity: ENTROPY.severity, minLength: 32, minBitsPerChar: ENTROPY.minBitsPerChar }
    };
}

module.exports = {
    SCHEMA,
    MODES,
    DEFAULT_MODE,
    BLOCK_CODE,
    PATTERN_IDS,
    PATTERNS,
    mode,
    scan,
    filterText,
    filterBody,
    setAuditSink,
    describe
};
