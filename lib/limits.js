/**
 * Vant size caps - ONE policy for every door, stream and relayed payload.
 *
 * (vant#617) The caps existed, but each lived in its own module: the REST door
 * capped a body at 1 MiB, the MCP door at 1 MiB, the webhook receiver at 1 MiB,
 * the traveler at 512 KiB of slots, the outbound transport at 32 MiB of
 * response, and the stream shard at 90000 chars. The danger was never one
 * number being wrong: it was that a caller could pick the door with the weakest
 * cap, and that a relay could forward a payload the receiving door would refuse.
 *
 * This module carries the numbers as they EXIST today, with the file each one
 * came from, plus `enforce()` - the one refusal path. It does not invent a cap
 * for a surface that has none: an uncapped surface is listed in `UNCAPPED()`
 * with the reason, and `enforce()` on it REFUSES, because a caller who believes
 * a cap is enforced is worse off than one who knows there is none.
 *
 * UNITS are explicit, because "1 MB" of a string is not 1 MB of bytes:
 *   bytes      - raw protocol bytes (a request body length, a Content-Length)
 *   chars      - JavaScript string length (UTF-16 code units), what `String.length`,
 *                `body.length` and `JSON.stringify(...).length` answer
 *   items      - a COUNT of rows (a queue depth), not a size at all
 * A surface is compared in its own unit against its own measurement. Never
 * convert by assumption: Buffer.byteLength(text) and text.length differ for any
 * non-ASCII payload, and a queue depth cannot be measured in either.
 *
 * (T1265-VANT-3TYCW) UNCAPPED() is EMPTY as of this pass: the three surfaces
 * that carried a payload with no cap - the REST door's request headers, its
 * response body, and the live stream queue's depth - are capped rows now. The
 * mechanism stays, because the next door to arrive without a number must be
 * listed (and refused) rather than assumed safe.
 *
 * Usage (the wiring the doors need):
 *
 *   const limits = require('./limits');
 *   const r = limits.enforce('rest.body', Buffer.byteLength(raw));   // returns, or throws typed
 *
 * @module limits
 */

'use strict';

const errors = require('./error');

const KiB = 1024;
const MiB = 1024 * KiB;

/**
 * The policy: every cap that exists in the tree today, with its source.
 * `bytes` is the cap in `unit`; `source` names the module and constant the
 * number comes from, so a drift in either place is a failed census (see
 * tests/limits-census.test.js - it parses both sides and compares).
 *
 * @type {Readonly<Object<string, {bytes:number, unit:'bytes'|'chars'|'items', source:string, door:string}>>}
 */
const SURFACES = Object.freeze({
    'rest.body': {
        bytes: 1 * MiB,
        unit: 'bytes',
        source: 'lib/server.js requestLimit default (1 MiB)',
        door: 'the REST door (lib/server.js) - Content-Length and the streamed body',
    },
    'mcp.body': {
        bytes: 1 * MiB,
        unit: 'bytes',
        source: 'lib/mcp.js MCP_BODY_LIMIT (1 MiB)',
        door: 'the MCP door (lib/mcp.js) - JSON-RPC request body',
    },
    'webhook.body': {
        bytes: 1 * MiB,
        unit: 'bytes',
        source: 'lib/webhooks.js WEBHOOK_BODY_LIMIT (1 MiB)',
        door: 'the webhook receiver (lib/webhooks.js) - the delivered event body',
    },
    'traveler.slots': {
        bytes: 524288,
        unit: 'chars',
        source: 'lib/traveler.js TRAVEL_MAX_CTEXT (512 KiB of JSON text)',
        door: 'a traveler packet (lib/traveler.js) - the state slots, before mint/advance/persist',
    },
    'provider.response': {
        bytes: 32 * MiB,
        unit: 'chars',
        source: 'lib/remote.js maxBodyChars default (32 MiB of chars)',
        door: 'a model provider response (lib/remote.js) - before JSON.parse',
    },
    'network.response': {
        bytes: 32 * MiB,
        unit: 'chars',
        source: 'lib/network.js CONFIG.MAX_BODY_CHARS (32 MiB of chars)',
        door: 'the shared outbound transport (lib/network.js) - a streamed response',
    },
    'stream.shard': {
        bytes: 90000,
        unit: 'chars',
        source: 'lib/stream.js STREAM_SHARD_LIMIT (90000 chars per shard)',
        door: 'the stream queue at rest (lib/stream.js) - one shard document',
    },
    // (T1265-VANT-3TYCW) The three surfaces that used to be listed as uncapped.
    'rest.headers': {
        bytes: 16 * KiB,
        unit: 'bytes',
        source: 'lib/server.js HEADER_BLOCK_LIMIT (16 KiB, the documented Node default)',
        door: 'the REST door (lib/server.js) - the request line and header block, before routing',
    },
    'rest.response': {
        bytes: 1 * MiB,
        unit: 'chars',
        source: 'lib/server.js RESPONSE_BODY_LIMIT (1 MiB of JSON chars)',
        door: 'the REST door (lib/server.js) - the serialized answer, before writeHead',
    },
    'stream.queue': {
        bytes: 1000,
        unit: 'items',
        source: 'lib/stream.js STREAM_QUEUE_MAX_ITEMS (1000 rows per stream and scope)',
        door: 'the live stream queue (lib/stream.js) - the pending rows of one stream in one scope',
    },
});

/**
 * Surfaces that carry a payload and have NO cap today. Each row states why, and
 * `enforce()` refuses on it: a caller cannot accidentally believe a cap ran.
 * A cap that lands for one of these deletes its row here AND in the census pin.
 *
 * Empty on purpose since T1265-VANT-3TYCW (see the module header). Do not
 * delete the map: `enforce()` reads it to refuse a listed-but-uncapped surface,
 * and a future door without a number belongs here with its reason.
 */
const UNCAPPED = Object.freeze({});

/** The codes this module refuses with. */
const CODES = Object.freeze({
    UNKNOWN_SURFACE: 'LIMIT_UNKNOWN_SURFACE',
    UNCAPPED_SURFACE: 'LIMIT_UNCAPPED_SURFACE',
    MEASUREMENT_INVALID: 'LIMIT_MEASUREMENT_INVALID',
    // (T1265-VANT-3TYCW) one name for the refusal, from the one catalogue:
    // the REST door answers this on a response body, so the status table has to
    // know it (413). The literal it used before was the same string, unmapped.
    EXCEEDED: errors.CODES.LIMIT_EXCEEDED,
});

/** Every surface name this module knows (capped or not). */
function surfaces() {
    return Object.freeze([...Object.keys(SURFACES), ...Object.keys(UNCAPPED)]);
}

/** The cap row for a surface, or null (a typo is null here, a refusal in enforce). */
function capOf(surface) {
    return Object.prototype.hasOwnProperty.call(SURFACES, surface) ? SURFACES[surface] : null;
}

/** Why a surface carries no cap, or null when it has one (or is unknown). */
function uncappedReason(surface) {
    return Object.prototype.hasOwnProperty.call(UNCAPPED, surface) ? UNCAPPED[surface] : null;
}

/**
 * Measure a payload for a surface and refuse when it is over the cap.
 *
 * Fail-closed on every axis:
 *   - an unknown surface refuses (a typo must not read as "no limit"),
 *   - a surface with no cap refuses (an uncapped surface cannot be enforced),
 *   - a non-finite or negative measurement refuses (a broken probe is not a pass),
 *   - only a measurement at or under the cap returns.
 *
 * @param {string} surface - a key of SURFACES
 * @param {number} measured - the payload size in the surface's own unit
 * @param {Object} [details] - extra context copied onto the refusal (route, peer, id)
 * @returns {{ok:true, surface:string, measured:number, cap:number, unit:string, remaining:number}}
 */
function enforce(surface, measured, details) {
    const row = capOf(surface);
    if (!row) {
        const reason = uncappedReason(surface);
        if (reason) {
            throw new errors.VantError(
                `limits: surface "${surface}" has NO cap - it cannot be enforced: ${reason}`,
                { code: CODES.UNCAPPED_SURFACE, retryable: false, details: { surface, ...details } }
            );
        }
        throw new errors.VantError(
            `limits: unknown surface "${surface}" (known: ${surfaces().join(', ')})`,
            { code: CODES.UNKNOWN_SURFACE, retryable: false, details: { surface, ...details } }
        );
    }
    if (typeof measured !== 'number' || !Number.isFinite(measured) || measured < 0) {
        throw new errors.VantError(
            `limits: ${surface} measurement must be a finite non-negative number, got ${String(measured)}`,
            { code: CODES.MEASUREMENT_INVALID, retryable: false, details: { surface, measured, ...details } }
        );
    }
    if (measured > row.bytes) {
        throw new errors.VantError(
            `limits: ${surface} is ${measured} ${row.unit} over its ${row.bytes} ${row.unit} cap`
            + ` (source: ${row.source})`,
            {
                code: CODES.EXCEEDED,
                retryable: false,
                details: { surface, measured, cap: row.bytes, unit: row.unit, source: row.source, ...details },
            }
        );
    }
    return { ok: true, surface, measured, cap: row.bytes, unit: row.unit, remaining: row.bytes - measured };
}

module.exports = {
    SURFACES,
    UNCAPPED,
    CODES,
    KiB,
    MiB,
    surfaces,
    capOf,
    uncappedReason,
    enforce,
};
