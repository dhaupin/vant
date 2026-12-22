'use strict';

/**
 * Operation words, in one place (T1059).
 *
 * Two verdict surfaces answer "may this operation run?" and each kept its own
 * copy of the READ canon: `lib/rls.js` (which decides the habitat mode) and
 * `lib/system.js` (which decides whether a word is known at all). The two copies
 * were identical the day this module was written, which is the problem - a verb
 * added to one and not the other makes `vant rls allow <verb>` and
 * `vant system allow <verb>` disagree about the same word, and the round-9 audit
 * exists because a verdict surface that fails OPEN on an unclassified word is
 * not a gate.
 *
 * The two surfaces keep their DIFFERENT defaults on purpose (round 9, R9-1/R9-2):
 *
 *   rls      unknown word -> WRITE  (the stricter habitat mode: guests.js
 *                                    classifyTool's "unknown = write")
 *   system   unknown word -> refused (a pass-through dashboard with no policy
 *                                     of its own should not bless a word it has
 *                                     never heard of)
 *
 * `classify()` answers the shared question - read, write, or unknown - and each
 * caller applies its own default to the `unknown` answer.
 */

// The READ canon: verbs whose whole effect is to observe.
const READ_OPS = Object.freeze([
    'read', 'get', 'list', 'ls', 'load', 'state', 'status', 'info',
    'inspect', 'verify', 'peek', 'search', 'summary', 'health', 'whoami',
    'describe'
]);

// The WRITE canon: the vocabulary the sudo/escrow/habitat surfaces actually use.
const WRITE_OPS = Object.freeze([
    'write', 'create', 'update', 'delete', 'commit', 'set', 'record',
    'mint', 'grant', 'revoke', 'assign', 'spawn', 'exec', 'execute', 'run', 'shell'
]);

const READ = new Set(READ_OPS);
const WRITE = new Set(WRITE_OPS);

/** Normalize an operation word the way both surfaces do. */
function word(op) {
    return typeof op === 'string' ? op.trim().toLowerCase() : '';
}

/**
 * Classify one operation word.
 * @param {*} op
 * @returns {'read'|'write'|'unknown'}
 */
function classify(op) {
    const w = word(op);
    if (READ.has(w)) return 'read';
    if (WRITE.has(w)) return 'write';
    return 'unknown';
}

/** True only for a word in the READ canon (an unknown word is never a read). */
function isRead(op) {
    return READ.has(word(op));
}

module.exports = { READ_OPS, WRITE_OPS, classify, isRead, word };
