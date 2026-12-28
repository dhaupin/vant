'use strict';

/**
 * Memory revisions (vant#627): a monotonic counter per memory row, and a
 * compare-and-swap that REFUSES a lost update instead of performing it.
 *
 * THE GAP. `memory.state()` merges provenance for note-shaped values (#253)
 * but its write was unconditional: two writers that both read rev 3 both
 * wrote, and the surviving row was whichever finished last. Both callers
 * believed they had succeeded. In a crew (several agents, or an agent and the
 * operator) that is routine, not exotic.
 *
 * WHAT THIS IS. One integer, `rev`, carried INSIDE the row's own JSON envelope
 * (the state family already round-trips an object through `brain.write` ->
 * `brain.load`, so no sidecar file and no second write: a sidecar would
 * introduce exactly the non-atomic window this module exists to close).
 *
 * WHAT THIS IS AND IS NOT. This module owns the counter, the shape and the
 * refusal; it does no locking itself. lib/memory.js serializes checked writes
 * (`expectRev`) under the cross-process mutex (lib/lock.js) around the
 * re-read -> assertExpect -> write body, so two peers cannot both pass the
 * check. The storage layer is still not transactional, so checked learn()
 * writes persist a write-ahead intent before reserving the revision (T1192);
 * `memory.recover()` (and the next checked write for the same document) heals
 * process death between the reservation and the document write. See
 * docs/brain/memory-conflicts.md. Callers that pass no `expectRev` keep
 * last-wins behaviour and skip the checked-write lock, which is why this is
 * additive to every existing site.
 *
 * The schema tag is for a reader that wants to tell a legacy row (no `rev`) from
 * a revision-0 row (a row whose only write predates the counter).
 */

const SCHEMA = 'vant.memory-rev/1';
const CONFLICT_CODE = 'E_MEMORY_CONFLICT';

/**
 * The revision of a stored row. A legacy row (written before this counter) is
 * revision 0, and a row that also carries the #253 note `revision` uses that as
 * the floor so an upgraded note does not restart the count.
 */
function readRev(row) {
    if (!row || typeof row !== 'object') return 0;
    const own = Number(row.rev);
    if (Number.isFinite(own) && own >= 0) return Math.floor(own);
    const legacy = Number(row.revision);
    if (Number.isFinite(legacy) && legacy >= 0) return Math.floor(legacy);
    return 0;
}

/** True when the row exists but predates the counter (no `rev` field at all). */
function isLegacy(row) {
    return !!row && typeof row === 'object' && !Object.prototype.hasOwnProperty.call(row, 'rev');
}

/** The revision a write over `row` should store. */
function nextRev(row) {
    return readRev(row) + 1;
}

/** A copied row with the caller-visible fields, for a refusal to carry. */
function snapshot(row) {
    if (!row || typeof row !== 'object') return null;
    const out = {};
    for (const k of ['rev', 'revision', 'value', 'storedAt', 'expiresAt', 'durable', 'writers', 'deleted', 'prunedAt', 'removedBy', 'multiWriter']) {
        if (Object.prototype.hasOwnProperty.call(row, k)) out[k] = row[k];
    }
    return out;
}

/**
 * Refuse when the caller's expected revision is not the stored one.
 *
 * @param {string} key - the state key (as the caller wrote it)
 * @param {number} expected - the revision the caller read
 * @param {object|null} current - the stored row (null = absent)
 * @param {object} attempted - { value, storedAt, rev } the refused write
 * @throws {Error} typed E_MEMORY_CONFLICT carrying BOTH versions
 */
function assertExpect(key, expected, current, attempted) {
    if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
        const errors = require('./error');
        throw new errors.VantError(
            'memory.state(' + key + '): expectRev must be a non-negative integer, got ' + JSON.stringify(expected),
            { code: errors.CODES.MEMORY_INPUT_INVALID, retryable: false }
        );
    }
    const actual = readRev(current);
    if (actual === expected) return actual;

    const errors = require('./error');
    const cur = snapshot(current);
    const att = { rev: nextRev(current), value: attempted && attempted.value, storedAt: attempted && attempted.storedAt };
    throw new errors.VantError(
        'memory.state(' + key + '): lost update refused - expected rev ' + expected + ', the row is at rev ' + actual
        + (cur ? '' : ' (the row is absent: another writer removed it, or the expected revision was never stored)'),
        {
            code: CONFLICT_CODE,
            retryable: false,
            details: {
                schema: SCHEMA,
                key,
                expectedRev: expected,
                actualRev: actual,
                current: cur,
                attempted: att,
                legacy: isLegacy(current)
            }
        }
    );
}

module.exports = {
    SCHEMA,
    CONFLICT_CODE,
    readRev,
    isLegacy,
    nextRev,
    snapshot,
    assertExpect
};
