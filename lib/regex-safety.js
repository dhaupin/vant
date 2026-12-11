/**
 * Operator-supplied pattern safety (vant#618).
 *
 * A `new RegExp` over a value an operator, a config file or a peer supplied is a
 * remote outage in Node: one catastrophic-backtracking pattern blocks the only
 * thread, so every request stalls. This module is the one door for compiling
 * such a pattern, and it refuses at LOAD with a typed `VantError` that names the
 * rule that fired.
 *
 * Rules (each is a finding, and the first finding decides the refusal):
 *   NOT_A_STRING           the pattern is not a string
 *   TOO_LONG               over MAX_PATTERN_LENGTH characters (always refused)
 *   SYNTAX                 the engine rejects it (typed, not a raw SyntaxError)
 *   UNBALANCED             an unclosed group, class, or a trailing backslash
 *   NESTED_QUANTIFIER      a repetition OF a repetition whose ceiling allows
 *                          more than one attempt: `(a+)+`, `(a*)*`, `([a-z]+){2,}`
 *   AMBIGUOUS_ALTERNATION  (heuristic) an unbounded repetition of a group whose
 *                          alternatives overlap as a prefix pair: `(a|aa)+`;
 *                          `(a|b)*` and `(ab|ac)+` stay legal
 *   BACKREFERENCE          `\1`..`\9` / `\k<name>`: a backreference beside
 *                          alternation is exponential
 *   REPEAT_TOO_LARGE       a `{n,m}` ceiling above MAX_REPEAT
 *
 * Allowed on purpose - these cannot stack ambiguity into a product:
 *   `(ab)+`      a repetition of a group with no inner quantifier
 *   `(\d+)?`     an OPTIONAL quantified group: one extra attempt, not a product
 *   `(a{2})+`    an exact repeat inside the group is still a single count
 *
 * Escape hatch: `{ unsafe: true }` compiles a shape the scanner flags and calls
 * `onUnsafe` (default: one audit warn) with the rule list. The length ceiling and
 * a real syntax check still run: an operator can opt into a SLOW pattern, never
 * into an unbounded or unparseable one.
 *
 * Globs go through `globToRegExp`, which ESCAPES every metacharacter before it
 * maps `*` to `.*`, so a glob cannot express a quantifier at all. Runs of `*`
 * collapse first (500 stars are one `.*`, not 500).
 */

'use strict';

const errors = require('./error');

const MAX_PATTERN_LENGTH = 512;
const MAX_GLOB_LENGTH = 256;
const MAX_REPEAT = 10000;

const HINTS = {
    NOT_A_STRING: 'a pattern must be a string',
    TOO_LONG: `a pattern longer than ${MAX_PATTERN_LENGTH} characters is refused`,
    SYNTAX: 'the regular expression engine rejected the source',
    UNBALANCED: 'a group, character class or escape is not closed',
    NESTED_QUANTIFIER: 'a repetition of a repetition can backtrack exponentially',
    AMBIGUOUS_ALTERNATION: 'an unbounded repeat of overlapping alternatives can backtrack exponentially',
    BACKREFERENCE: 'a backreference beside alternation can backtrack exponentially',
    REPEAT_TOO_LARGE: `a repeat ceiling above ${MAX_REPEAT} is treated as unbounded`
};

/** Build the typed refusal. `patternRule` lets a caller branch without parsing text. */
function _refuse(message, rule, extra = {}) {
    const err = new errors.VantError(message, {
        code: errors.CODES.INPUT_VALIDATION_FAILED,
        retryable: false,
        details: { patternRule: rule, ...extra }
    });
    // A caller branches on the rule without parsing the message.
    err.patternRule = rule;
    if (Array.isArray(extra.patternRules)) err.patternRules = extra.patternRules;
    return err;
}

/** The default opt-in warning: one audit warn line, never a silent allowance. */
function _defaultWarn(record) {
    try {
        const audit = require('./audit');
        if (audit && typeof audit.warn === 'function') {
            audit.warn(`[regex-safety] unsafe pattern accepted by operator (${record.rules.join(', ')}): ${record.source.slice(0, 80)}`);
        }
    } catch (_e) {
        // The record still reaches the caller; a missing audit chain must not
        // turn an accepted pattern into a crash.
    }
}

/**
 * Read a repetition starting at `i`. Returns `{ end, max, unbounded }` or null.
 * `max === null` means no ceiling (`*`, `+`, `{n,}`); `max === 1` is `?`.
 */
function _repeatAt(src, i) {
    const c = src[i];
    if (c === '*' || c === '+') return { end: i, max: null, unbounded: true, exact: false };
    if (c === '?') return { end: i, max: 1, unbounded: false, exact: false };
    if (c === '{') {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
        if (!m) return null; // a literal `{`
        // `{n}` is an EXACT count: `(a{2})+` is `(aa)+`, a fixed string repeated,
        // so it cannot stack ambiguity and does not mark the group as quantified.
        if (m[2] === undefined) return { end: i + m[0].length - 1, max: Number(m[1]), unbounded: false, exact: true };
        const max = m[2] === '' ? null : Number(m[2]);
        return { end: i + m[0].length - 1, max, unbounded: max === null, exact: false };
    }
    return null;
}

/** A repeat "varies" when it can attempt more than once or clock out unbounded. */
function _varies(repeat) {
    if (!repeat || repeat.exact) return false;
    return repeat.unbounded || (repeat.max !== null && repeat.max > 1);
}

/**
 * Do two `|` alternatives overlap as a PREFIX pair (`(a|aa)`)? That is the shape
 * an unbounded repeat turns exponential; `(a|b)` and `(ab|ac)` differ before one
 * ends, so they stay linear and are not flagged. Character-level and literal:
 * a class-vs-literal overlap (`(a[0-9]|a1)`) is NOT detected, which is the
 * honest limit of a cheap scan.
 */
function _alternativesOverlap(body) {
    const alts = [];
    let depth = 0;
    let inClass = false;
    let cur = '';
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '\\') { cur += c + (body[i + 1] || ''); i++; continue; }
        if (inClass) { cur += c; if (c === ']') inClass = false; continue; }
        if (c === '[') { inClass = true; cur += c; continue; }
        if (c === '(') { depth++; cur += c; continue; }
        if (c === ')') { depth--; cur += c; continue; }
        if (c === '|' && depth === 0) { alts.push(cur); cur = ''; continue; }
        cur += c;
    }
    alts.push(cur);
    if (alts.length < 2) return false;
    for (let a = 0; a < alts.length; a++) {
        for (let b = a + 1; b < alts.length; b++) {
            const x = alts[a].trim();
            const y = alts[b].trim();
            if (x === y) return true;              // identical alternatives
            if (!x || !y) return true;              // an empty alternative repeats freely
            const n = Math.min(x.length, y.length);
            if (x.slice(0, n) === y.slice(0, n) && x.length !== y.length) return true;
        }
    }
    return false;
}

/**
 * Scan the SOURCE for the shapes above. This is a structural read of the
 * pattern text, not a second regex engine: it tracks group frames so a
 * quantifier applied to a quantified group is visible.
 */
function _scan(src) {
    const findings = [];
    const stack = []; // { hasQuant, hasAlt }
    let inClass = false;
    let escaped = false;

    const mark = (key) => {
        const parent = stack[stack.length - 1];
        if (parent) parent[key] = true;
    };

    for (let i = 0; i < src.length; i++) {
        const c = src[i];

        if (escaped) {
            if (/[1-9]/.test(c)) findings.push('BACKREFERENCE');
            if (c === 'k' && src[i + 1] === '<') findings.push('BACKREFERENCE');
            escaped = false;
            continue;
        }
        if (c === '\\') { escaped = true; continue; }
        if (inClass) {
            if (c === ']') inClass = false;
            continue;
        }
        if (c === '[') { inClass = true; continue; }

        if (c === '(') {
            // Consume the group modifier so `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`
            // and `(?<name>` are not read as a `?` repetition.
            let j = i + 1;
            if (src[j] === '?') {
                j++;
                if (src[j] === '<') {
                    const named = /^<([A-Za-z_$][\w$]*)>/.exec(src.slice(j));
                    j += named ? named[0].length : 1;
                } else if (src[j] === '=' || src[j] === '!' || src[j] === ':') {
                    j++;
                }
            }
            stack.push({ hasQuant: false, hasAlt: false, start: j });
            i = j - 1;
            continue;
        }

        if (c === ')') {
            const frame = stack.pop();
            if (!frame) { findings.push('UNBALANCED'); continue; }
            const repeat = _repeatAt(src, i + 1);
            if (repeat) {
                // The outer repetition is the telling half: `?` and `{n}` give a
                // bounded number of attempts, so `(\d+)?` stays legal.
                if (frame.hasQuant && _varies(repeat)) {
                    findings.push('NESTED_QUANTIFIER');
                }
                if (frame.hasAlt && repeat.unbounded && _alternativesOverlap(src.slice(frame.start, i))) {
                    findings.push('AMBIGUOUS_ALTERNATION');
                }
                if (repeat.max !== null && repeat.max > MAX_REPEAT) findings.push('REPEAT_TOO_LARGE');
                mark('hasQuant');
                i = repeat.end;
                continue;
            }
            if (frame.hasQuant) mark('hasQuant');
            if (frame.hasAlt) mark('hasAlt');
            continue;
        }

        if (c === '|') { mark('hasAlt'); continue; }

        const repeat = _repeatAt(src, i);
        if (repeat) {
            if (_varies(repeat)) mark('hasQuant');
            if (repeat.max !== null && repeat.max > MAX_REPEAT) findings.push('REPEAT_TOO_LARGE');
            i = repeat.end;
        }
    }

    if (escaped || inClass || stack.length) findings.push('UNBALANCED');
    return [...new Set(findings)];
}

/**
 * Validate an operator-supplied pattern.
 * @param {string} source
 * @param {{unsafe?: boolean, onUnsafe?: Function}} [options]
 * @returns {{source: string, rules: string[], unsafe: boolean, regex: RegExp|null}}
 * @throws {errors.VantError} code INPUT_VALIDATION_FAILED, `details.patternRule`
 */
function validatePattern(source, options = {}) {
    if (typeof source !== 'string') {
        throw _refuse('Pattern refused (NOT_A_STRING): ' + HINTS.NOT_A_STRING, 'NOT_A_STRING');
    }
    if (source.length > MAX_PATTERN_LENGTH) {
        throw _refuse(
            `Pattern refused (TOO_LONG): ${source.length} characters, ceiling ${MAX_PATTERN_LENGTH}`,
            'TOO_LONG',
            { length: source.length, ceiling: MAX_PATTERN_LENGTH }
        );
    }

    // The engine's own parse runs even for an opt-in: a pattern that cannot
    // compile is a bug, not a slow pattern.
    let regex = null;
    try {
        regex = new RegExp(source);
    } catch (e) {
        throw _refuse('Pattern refused (SYNTAX): ' + e.message, 'SYNTAX');
    }

    const rules = _scan(source);
    if (!rules.length) return { source, rules, unsafe: false, regex };

    if (options.unsafe === true) {
        const record = { source, rules, unsafe: true };
        (typeof options.onUnsafe === 'function' ? options.onUnsafe : _defaultWarn)(record);
        return { ...record, regex };
    }

    const rule = rules[0];
    throw _refuse(
        `Pattern refused (${rule}): ${HINTS[rule] || 'the shape is refused'} - pass { unsafe: true } to accept it knowingly`,
        rule,
        { patternRules: rules }
    );
}

/** Compile a valid pattern. Flags are passed through the engine. */
function compilePattern(source, flags = '', options = {}) {
    const verdict = validatePattern(source, options);
    return new RegExp(verdict.source, flags);
}

/** Predicate form for callers that ask before they compile. */
function isSafePattern(source, options = {}) {
    try {
        validatePattern(source, options);
        return true;
    } catch (_e) {
        return false;
    }
}

/**
 * Compile a glob ('myorg/*') to an anchored regex, linear by construction:
 * every metacharacter is escaped BEFORE `*` becomes `.*`, so a glob cannot
 * express a quantifier.
 */
function globToRegExp(pattern, options = {}) {
    if (typeof pattern !== 'string') {
        throw _refuse('Glob refused (NOT_A_STRING): ' + HINTS.NOT_A_STRING, 'NOT_A_STRING');
    }
    if (pattern.length > MAX_GLOB_LENGTH) {
        throw _refuse(
            `Glob refused (TOO_LONG): ${pattern.length} characters, ceiling ${MAX_GLOB_LENGTH}`,
            'TOO_LONG',
            { length: pattern.length, ceiling: MAX_GLOB_LENGTH }
        );
    }
    const body = pattern
        .replace(/\*{2,}/g, '*')                                // 500 stars are one `.*`
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp('^' + body + '$', options.caseInsensitive ? 'i' : '');
}

/**
 * Validate a whole node filter expression ('glob(path, "a/*")'). An empty or
 * absent expression is a match-all and passes through untouched; a glob inside
 * it is compiled here so an unsafe one refuses at LOAD, not on the first event.
 */
function validateFilterExpression(expr) {
    if (expr == null || expr === '') return expr;
    if (typeof expr !== 'string') {
        throw _refuse('Filter refused (NOT_A_STRING): ' + HINTS.NOT_A_STRING, 'NOT_A_STRING');
    }
    if (expr.length > MAX_PATTERN_LENGTH) {
        throw _refuse(
            `Filter refused (TOO_LONG): ${expr.length} characters, ceiling ${MAX_PATTERN_LENGTH}`,
            'TOO_LONG',
            { length: expr.length, ceiling: MAX_PATTERN_LENGTH }
        );
    }
    const glob = /glob\(\s*[\w.]+\s*,\s*(['"])(.*?)\1\s*\)/g;
    let m;
    while ((m = glob.exec(expr)) !== null) globToRegExp(m[2]);
    return expr;
}

module.exports = {
    MAX_PATTERN_LENGTH,
    MAX_GLOB_LENGTH,
    MAX_REPEAT,
    validatePattern,
    compilePattern,
    isSafePattern,
    globToRegExp,
    validateFilterExpression
};
