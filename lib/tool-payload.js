'use strict';
/**
 * ONE gate for a tool-call payload (vant#633).
 *
 * THE FINDING. A tool call is a JSON document written by someone else: a
 * provider, a guest, an agent, a browser tab. The door parsed it with the
 * runtime's `JSON.parse` and handed the object to `_executeTool`, which then
 * ran the declared schema (`_validateToolInput`) - a validator that is
 * permissive on everything the schema does not name, by design, because the
 * 269 inputSchemas were decorative until P1 #14 taught it to check declared
 * constraints. Measured on `10b3824e`, against a live MCP door and the
 * in-process seam:
 *
 *   extra field          200, the tool ran and the smuggled key was ignored
 *   duplicate key        200, `{"a":1,"a":2}` arrived as `{a:2}` (last wins,
 *                        silently - the classic parser differential)
 *   1000-level nesting   200, the nested object reached the handler
 *   2 MB body            413 - the door's own MCP_BODY_LIMIT already refused it
 *   10 MB, in-process    ACCEPTED - `mcp.execute(name, args)` had no cap at all
 *
 * So the door capped the BODY and nothing capped the PAYLOAD, and three of the
 * four shapes above are the ones an untrusted provider actually uses.
 *
 * THE RULE, in one place, so the two doors cannot drift:
 *   - the whole payload is at most `MAX_CHARS` (1 MiB, the door's own body
 *     budget): a payload larger than the wire that carried it is not a payload
 *     this process should try to interpret;
 *   - no object key appears twice. The tokenizer below reads the KEYS, so a
 *     duplicate is refused on the TEXT, before any value is materialised and
 *     before a handler can read whichever copy a parser picked;
 *   - nesting is at most `MAX_DEPTH`; one object holds at most `MAX_KEYS`
 *     keys, one array at most `MAX_ARRAY` items, one string at most
 *     `MAX_STRING` characters;
 *   - an argument the tool's schema does not declare is refused when the
 *     schema declares its own `properties` and does not say
 *     `additionalProperties: true`. A bare `{type:'object'}` schema (a legacy
 *     tool) still accepts anything: "declared nothing" is not "declared
 *     closed".
 *
 * The payload text is never echoed in a refusal (it can carry a credential),
 * and a refusal names only argument NAMES, which the schema already publishes.
 *
 * WHERE IT IS WIRED (both in `lib/mcp.js`, the one dispatcher every door face
 * rides):
 *   1. the MCP door body parse - `parse()` replaces `JSON.parse`, so the
 *      duplicate-key and depth refusals happen on the text. The
 *      `MCP_BODY_LIMIT` streamed read still refuses a body over 1 MiB with 413
 *      before this runs, exactly as before;
 *   2. `_executeTool` - `assertArguments()` grades the object form, for
 *      execute / call / the `vant_call` handoff and for an in-process
 *      `mcp.execute()`, which previously had no cap at all.
 *
 *   3. the stdio lane (`bin/mcp.js`) - `parseRequest()` sends a JSON request
 *      body through `parse()` before dispatch, so the duplicate-key, depth and
 *      size refusals happen on the text there too; a YAML body keeps the
 *      format parser, so the duplicate-key refusal is a JSON-lane guarantee,
 *      not a YAML one. A refused stdio payload answers JSON-RPC -32700, the
 *      same answer the HTTP door gives.
 *
 * STILL NOT WIRED, AND NAMED rather than hidden: a caller that hands over an
 * already-parsed object cannot be checked for duplicates (the parser already
 * collapsed them), and the caps are module constants, not env-tunable.
 *
 * Pins: `tests/tool-payload.test.js`.
 */

const errors = require('./error');

/** The whole payload, in JavaScript string characters. */
const MAX_CHARS = 1024 * 1024;
/** Nesting levels below the root. */
const MAX_DEPTH = 32;
/** Keys in one object. */
const MAX_KEYS = 512;
/** Items in one array. */
const MAX_ARRAY = 10000;
/** Characters in one string value. Half the payload budget: one argument that
 *  eats the whole document is not a field, and the door's 1 MiB body cap still
 *  bounds the total. Measured before choosing it: the largest string any suite
 *  in this repo sends is 200000 characters (`tests/wal.test.js`), so half the
 *  budget refuses no real call. */
const MAX_STRING = 512 * 1024;

const TOO_LARGE = 'E_TOOL_PAYLOAD_TOO_LARGE';
const DUPLICATE_KEY = 'E_TOOL_PAYLOAD_DUPLICATE_KEY';
const INVALID = 'E_TOOL_PAYLOAD_INVALID';
const UNKNOWN_ARGUMENT = 'E_TOOL_ARGUMENT_UNKNOWN';

function _code(name) {
    return (errors.CODES && errors.CODES[name]) || name;
}

function _refuse(name, status, message, details) {
    return new errors.VantError(message, {
        code: _code(name),
        statusCode: status,
        retryable: false,
        details
    });
}

/** A tool name can arrive from a request: print it short and printable-only. */
function _printable(value) {
    const s = String(value === undefined || value === null ? '' : value);
    let out = '';
    for (let i = 0; i < s.length && out.length < 80; i++) {
        const code = s.charCodeAt(i);
        out += (code < 0x20 || code > 0x7e) ? '?' : s[i];
    }
    return out || '(unnamed)';
}

// ==================== THE TOKENIZER ====================
// A validating pass over the TEXT, not a parser: the value still comes from
// `JSON.parse`, which stays the one authority on JSON semantics. This pass
// exists only because `JSON.parse` cannot answer the three questions that
// matter here - which keys were written twice, how deep the document goes, and
// how big one string is - and because a refusal has to happen before a
// 1000-deep object is built.

const _WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

function _scan(text) {
    const s = text;
    const n = s.length;
    let i = 0;

    const fail = (why, at) => {
        throw _refuse(INVALID, 400,
            'tool payload is not valid JSON: ' + why + ' at offset ' + at,
            { offset: at, reason: why, bytes: n });
    };
    const isDigit = (at) => {
        const c = s.charCodeAt(at);
        return c >= 0x30 && c <= 0x39;
    };
    const ws = () => {
        while (i < n && _WS.has(s.charCodeAt(i))) i++;
    };

    /** Consume one string; return its [start, end) INCLUDING the quotes. */
    function string() {
        const start = i;
        if (s.charCodeAt(i) !== 0x22) fail('expected a string', i);
        i++;
        while (i < n) {
            const c = s.charCodeAt(i);
            if (c === 0x22) { i++; return { start, end: i }; }
            if (c < 0x20) fail('a control character inside a string', i);
            if (c === 0x5c) {
                i++;
                const e = s.charCodeAt(i);
                if (e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62
                    || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74) {
                    i++;
                } else if (e === 0x75) {
                    i++;
                    for (let k = 0; k < 4; k++) {
                        const h = s.charCodeAt(i);
                        const hex = (h >= 0x30 && h <= 0x39) || (h >= 0x61 && h <= 0x66) || (h >= 0x41 && h <= 0x46);
                        if (!hex) fail('a bad \\u escape', i);
                        i++;
                    }
                } else {
                    fail('a bad escape sequence', i);
                }
                continue;
            }
            i++;
        }
        fail('an unterminated string', start);
    }

    function number() {
        const start = i;
        if (s.charCodeAt(i) === 0x2d) i++;
        if (s.charCodeAt(i) === 0x30) {
            i++;
        } else if (isDigit(i)) {
            while (isDigit(i)) i++;
        } else {
            fail('expected a digit', i);
        }
        if (s.charCodeAt(i) === 0x2e) {
            i++;
            if (!isDigit(i)) fail('expected a digit after "."', i);
            while (isDigit(i)) i++;
        }
        const e = s.charCodeAt(i);
        if (e === 0x65 || e === 0x45) {
            i++;
            const sign = s.charCodeAt(i);
            if (sign === 0x2b || sign === 0x2d) i++;
            if (!isDigit(i)) fail('expected a digit in the exponent', i);
            while (isDigit(i)) i++;
        }
        if (i === start) fail('expected a number', start);
    }

    function literal(word) {
        for (let k = 0; k < word.length; k++) {
            if (s.charCodeAt(i + k) !== word.charCodeAt(k)) fail('expected "' + word + '"', i);
        }
        i += word.length;
    }

    function value(depth) {
        if (depth > MAX_DEPTH) {
            throw _refuse(INVALID, 400,
                'tool payload nests deeper than ' + MAX_DEPTH + ' levels at offset ' + i
                + ' - a document that deep is not an argument object',
                { offset: i, depth, maxDepth: MAX_DEPTH });
        }
        ws();
        const c = s.charCodeAt(i);

        if (c === 0x7b) { // {
            i++;
            ws();
            if (s.charCodeAt(i) === 0x7d) { i++; return; }
            const keys = new Set();
            let count = 0;
            for (;;) {
                ws();
                if (s.charCodeAt(i) !== 0x22) fail('expected an object key', i);
                const at = i;
                const span = string();
                let key;
                try {
                    key = JSON.parse(s.slice(span.start, span.end));
                } catch (e) {
                    fail('a key that is not a valid string', at);
                }
                if (keys.has(key)) {
                    throw _refuse(DUPLICATE_KEY, 400,
                        'tool payload writes the key "' + _printable(key) + '" twice at offset ' + at
                        + ' - a duplicate key is read differently by different parsers, so it is refused',
                        { offset: at, key: _printable(key) });
                }
                keys.add(key);
                count++;
                if (count > MAX_KEYS) {
                    throw _refuse(INVALID, 400,
                        'tool payload has an object with more than ' + MAX_KEYS + ' keys at offset ' + at,
                        { offset: at, keys: count, maxKeys: MAX_KEYS });
                }
                ws();
                if (s.charCodeAt(i) !== 0x3a) fail('expected ":"', i);
                i++;
                value(depth + 1);
                ws();
                const d = s.charCodeAt(i);
                if (d === 0x2c) { i++; continue; }
                if (d === 0x7d) { i++; return; }
                fail('expected "," or "}"', i);
            }
        }

        if (c === 0x5b) { // [
            const at = i;
            i++;
            ws();
            if (s.charCodeAt(i) === 0x5d) { i++; return; }
            let count = 0;
            for (;;) {
                count++;
                if (count > MAX_ARRAY) {
                    throw _refuse(INVALID, 400,
                        'tool payload has an array with more than ' + MAX_ARRAY + ' items at offset ' + at,
                        { offset: at, items: count, maxItems: MAX_ARRAY });
                }
                value(depth + 1);
                ws();
                const d = s.charCodeAt(i);
                if (d === 0x2c) { i++; continue; }
                if (d === 0x5d) { i++; return; }
                fail('expected "," or "]"', i);
            }
        }

        if (c === 0x22) {
            const at = i;
            const span = string();
            // Raw length over-counts escapes; over-counting a refusal bound is
            // the safe direction, and a 1 MiB string is not an argument.
            if (span.end - span.start - 2 > MAX_STRING) {
                throw _refuse(INVALID, 400,
                    'tool payload has a string longer than ' + MAX_STRING + ' characters at offset ' + at,
                    { offset: at, maxString: MAX_STRING });
            }
            return;
        }

        if (c === 0x74) { literal('true'); return; }
        if (c === 0x66) { literal('false'); return; }
        if (c === 0x6e) { literal('null'); return; }
        if (c === 0x2d || (c >= 0x30 && c <= 0x39)) { number(); return; }
        fail('expected a value', i);
    }

    value(0);
    ws();
    if (i !== n) fail('trailing characters after the value', i);
    return true;
}

/**
 * Parse a tool-call payload: the size cap, the duplicate-key refusal, the depth
 * cap and the per-string/per-array caps all run on the TEXT, then `JSON.parse`
 * supplies the value.
 *
 * @param {string} text - the raw request body
 * @param {{where?:string}} [opts]
 * @returns {*} the parsed value
 * @throws {VantError} E_TOOL_PAYLOAD_TOO_LARGE (413) / E_TOOL_PAYLOAD_DUPLICATE_KEY (400)
 *                     / E_TOOL_PAYLOAD_INVALID (400)
 */
function parse(text, opts) {
    const where = (opts && opts.where) || 'tool payload';
    if (typeof text !== 'string') {
        throw _refuse(INVALID, 400, where + ' must be a JSON string', { where });
    }
    if (text.length > MAX_CHARS) {
        throw _refuse(TOO_LARGE, 413,
            where + ' is ' + text.length + ' characters, over the ' + MAX_CHARS + ' character payload cap'
            + ' - it is refused before it is parsed',
            { where, chars: text.length, cap: MAX_CHARS });
    }
    _scan(text);
    try {
        return JSON.parse(text);
    } catch (e) {
        // The scanner and JSON.parse disagree: treat the parser as the truth
        // and answer a typed refusal rather than let a raw SyntaxError out.
        throw _refuse(INVALID, 400, where + ' is not valid JSON', { where, bytes: text.length });
    }
}

// ==================== THE OBJECT FORM ====================

function _walk(value, depth, seen, path) {
    if (depth > MAX_DEPTH) {
        throw _refuse(INVALID, 400,
            'tool arguments nest deeper than ' + MAX_DEPTH + ' levels'
            + (path ? ' (at ' + _printable(path) + ')' : ''),
            { depth, maxDepth: MAX_DEPTH, at: _printable(path) });
    }
    if (value === null) return;
    const kind = typeof value;
    if (kind === 'string') {
        if (value.length > MAX_STRING) {
            throw _refuse(INVALID, 400,
                'a tool argument is a string longer than ' + MAX_STRING + ' characters'
                + (path ? ' (at ' + _printable(path) + ')' : ''),
                { chars: value.length, maxString: MAX_STRING, at: _printable(path) });
        }
        return;
    }
    if (kind !== 'object') return;
    if (seen.has(value)) {
        throw _refuse(INVALID, 400,
            'tool arguments contain a reference cycle'
            + (path ? ' (at ' + _printable(path) + ')' : '')
            + ' - a JSON payload cannot contain one, so this is not a payload',
            { at: _printable(path), reason: 'cycle' });
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            if (value.length > MAX_ARRAY) {
                throw _refuse(INVALID, 400,
                    'a tool argument is an array of ' + value.length + ' items, over the ' + MAX_ARRAY + ' item cap'
                    + (path ? ' (at ' + _printable(path) + ')' : ''),
                    { items: value.length, maxItems: MAX_ARRAY, at: _printable(path) });
            }
            for (let k = 0; k < value.length; k++) _walk(value[k], depth + 1, seen, path + '[' + k + ']');
            return;
        }
        const keys = Object.keys(value);
        if (keys.length > MAX_KEYS) {
            throw _refuse(INVALID, 400,
                'a tool argument is an object with ' + keys.length + ' keys, over the ' + MAX_KEYS + ' key cap'
                + (path ? ' (at ' + _printable(path) + ')' : ''),
                { keys: keys.length, maxKeys: MAX_KEYS, at: _printable(path) });
        }
        for (const key of keys) _walk(value[key], depth + 1, seen, path ? path + '.' + key : key);
    } finally {
        seen.delete(value);
    }
}

/**
 * The keys a schema CLOSES the argument object to, or null when it closes
 * nothing.
 *
 * A tool that declares its properties and does not opt out is treated as
 * closed. A tool with no `properties` (a bare `{type:'object'}`, a legacy
 * schema-less tool) declares nothing, and "declared nothing" is not "declared
 * closed": it stays permissive, which is the contract `_validateToolInput`
 * already documents.
 */
function declaredKeys(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
    const props = schema.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
    const keys = Object.keys(props);
    if (keys.length === 0) return null;
    if (schema.additionalProperties === true) return null;
    return keys;
}

/**
 * Grade an argument OBJECT before a handler can read it. Returns `params`
 * unchanged, so the call site wraps in place.
 *
 * @param {string} tool - the tool name, for the refusal
 * @param {*} params - the arguments as the door / caller handed them over
 * @param {object} [schema] - the tool's declared inputSchema
 * @returns {*} params
 * @throws {VantError} a typed refusal (413 for size, 400 for shape)
 */
function assertArguments(tool, params, schema) {
    if (params === undefined || params === null) return params;
    if (typeof params !== 'object' || Array.isArray(params)) {
        throw _refuse(INVALID, 400,
            'arguments for tool "' + _printable(tool) + '" must be a JSON object, got '
            + (Array.isArray(params) ? 'array' : typeof params),
            { tool: _printable(tool), reason: 'not-an-object' });
    }

    let text;
    try {
        text = JSON.stringify(params);
    } catch (e) {
        throw _refuse(INVALID, 400,
            'arguments for tool "' + _printable(tool) + '" cannot be serialised (a cycle or a BigInt)',
            { tool: _printable(tool), reason: 'unserialisable' });
    }
    if (typeof text !== 'string') {
        throw _refuse(INVALID, 400,
            'arguments for tool "' + _printable(tool) + '" cannot be serialised',
            { tool: _printable(tool), reason: 'unserialisable' });
    }
    if (text.length > MAX_CHARS) {
        throw _refuse(TOO_LARGE, 413,
            'arguments for tool "' + _printable(tool) + '" are ' + text.length
            + ' characters, over the ' + MAX_CHARS + ' character payload cap',
            { tool: _printable(tool), chars: text.length, cap: MAX_CHARS });
    }

    _walk(params, 0, new Set(), '');

    const declared = declaredKeys(schema);
    if (declared) {
        const unknown = Object.keys(params).filter((k) => declared.indexOf(k) === -1);
        if (unknown.length > 0) {
            throw _refuse(UNKNOWN_ARGUMENT, 400,
                'tool "' + _printable(tool) + '" does not accept ' + unknown.map((k) => '"' + _printable(k) + '"').join(', ')
                + ' - a field the schema does not declare is refused, never silently ignored',
                { tool: _printable(tool), unknown: unknown.slice(0, 20).map(_printable), declared });
        }
    }
    return params;
}

module.exports = {
    MAX_CHARS,
    MAX_DEPTH,
    MAX_KEYS,
    MAX_ARRAY,
    MAX_STRING,
    CODES: Object.freeze({ TOO_LARGE, DUPLICATE_KEY, INVALID, UNKNOWN_ARGUMENT }),
    parse,
    scan: _scan,
    assertArguments,
    declaredKeys
};
