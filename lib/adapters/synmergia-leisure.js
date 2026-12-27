'use strict';

/**
 * Synmergia + Leisure — the play plug (the vant-side ledger seam).
 *
 * Leisure (lib/leisure.js) keeps an agent's WANT-LIST: things it would do
 * when free. This plug points that want-list at a gamestruct world
 * (Synmergia first), so an idle agent's free time is spent PLAYING the world
 * through the SAME four primitives — not a second protocol, just the lane
 * used without an objective.
 *
 * Division of labor (the composition law, vant#363/#364): the transport and
 * the choose-one-affordance step are owned by gamestruct; this file is the
 * vant-side seam and nothing else. gamestruct ships the generic
 * `pursueOne(client, opts)` (one play move, no objective, the same lane);
 * vant owns the want-list — recording wants, picking the next one, and
 * marking it pursued with the world's own result as the receipt. The
 * affordance choice is NOT re-implemented here.
 *
 * The loop (leisure's own shape, wired to a world):
 *   want (recorded here) -> idle (consult) -> pursueOne (gamestruct, one act)
 *   -> markPursued (the act is its own receipt).
 *
 * Deliberately small and honest: this is a seam, not an autonomy engine. It
 * never invents a want the agent did not record, and it never fabricates a
 * "learned" line — the world's own result is the receipt.
 *
 * Usage:
 *   const world = require('./adapters/synmergia').connect({ door, token });
 *   const play = require('./adapters/synmergia-leisure');
 *   play.seedWants(['explore the road', 'greet someone']);
 *   const out = await play.pursueOne(world);   // one want, one act
 */

const leisure = require('../leisure');
const errors = require('../error');

/**
 * A default want-list an agent can start from — ordinary, non-instrumental
 * things to do in a world. The agent (or its operator) may record its own.
 */
const DEFAULT_WANTS = [
    'look around the zone I am standing in',
    'greet a nearby player',
    'walk the road for a while',
];

/** Load (and cache) gamestruct's play plug once per process. */
let _pursuePromise = null;
function _pursueOne() {
    if (!_pursuePromise) {
        _pursuePromise = import('gamestruct/adapters/vant').then((m) => {
            if (typeof m.pursueOne !== 'function') {
                throw new errors.VantError('gamestruct play adapter exports no pursueOne', {
                    code: errors.CODES.NOT_IMPLEMENTED,
                    retryable: false
                });
            }
            return m.pursueOne;
        }).catch((e) => {
            // A failed import must not pin the module to a permanent rejection.
            _pursuePromise = null;
            throw e;
        });
    }
    return _pursuePromise;
}

/**
 * Record wants on the current brain's list. Idempotent per want string
 * (leisure.want dedupes), so seeding twice is safe.
 *
 * @param {string[]} wants
 * @returns {number} how many wants are on the list now
 */
function seedWants(wants = DEFAULT_WANTS) {
    if (!Array.isArray(wants)) {
        throw new errors.VantError('synmergia-leisure.seedWants: wants must be an array of strings', {
            code: errors.CODES.VAF_INPUT_INVALID,
            retryable: false
        });
    }
    for (const w of wants) {
        if (typeof w === 'string' && w.trim()) leisure.want(w.trim(), { note: 'synmergia play' });
    }
    return leisure.wantsToDo().length;
}

/**
 * Pursue exactly ONE want: consult the list, take one act in the world that
 * serves it (gamestruct's `pursueOne`), and mark the want pursued. Returns an
 * honest record.
 *
 * @param {SynmergiaWorld} world - a connected gamestruct world
 * @param {object} [opts] { want? }
 * @returns {Promise<object>} { ok, want?, act?, learned?, reason? }
 */
async function pursueOne(world, opts = {}) {
    const options = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    if (!world || typeof world.observe !== 'function' || typeof world.act !== 'function' || typeof world.nodes !== 'function') {
        return { ok: false, reason: 'pursueOne: a gamestruct world with observe, act and nodes is required' };
    }
    const pick = (typeof options.want === 'string' && options.want.trim())
        ? { want: options.want.trim() }
        : leisure.suggest();
    if (!pick) return { ok: false, reason: 'the want-list is empty - record a want first (seedWants)' };

    // The world's own affordance list is the only source of valid ids; the
    // door serves `actions[]`, so the node list is folded with the SAME
    // normalizer the catalog rides (exposed by the world as find()).
    let snap;
    try { snap = await world.observe(); }
    catch (e) {
        return { ok: false, want: pick.want, reason: 'the world could not be observed (' + ((e && e.message) || 'error') + ')' };
    }
    if (!snap || snap.ok === false) {
        return { ok: false, want: pick.want, reason: 'the world could not be observed (' + ((snap && snap.reason) || '?') + ')' };
    }

    // gamestruct owns the choose-one-act step. It reads a client's
    // `observe()` and `act()` directly, so it is handed a thin view whose
    // `observe()` is the door's node tree (via the same `doorNodes` normalizer
    // the catalog rides) - no second affordance model, no transport of ours.
    const view = {
        observe: async () => {
            try { return { ok: true, nodes: await world.nodes() }; }
            catch (e) { return { ok: false, reason: 'the world nodes could not be read (' + ((e && e.message) || 'error') + ')' }; }
        },
        act: (id, verb, value) => world.act(id, verb, value),
    };
    let pursue;
    try { pursue = await _pursueOne(); }
    catch (e) {
        return { ok: false, want: pick.want, reason: 'the play adapter could not be loaded (' + ((e && e.message) || 'error') + ')' };
    }
    let res;
    try {
        res = await pursue(view, { role: options.role, not: options.not, verb: options.verb, value: options.value });
    } catch (e) {
        return { ok: false, want: pick.want, reason: 'the world act failed (' + ((e && e.message) || 'error') + ')' };
    }
    if (!res || res.ok === false) {
        const why = (res && res.reason) || 'nothing to do here';
        // A world with nothing to offer is honest, not a fabricated act; the
        // want is NOT marked pursued (it was not).
        return { ok: false, want: pick.want, reason: why, result: res };
    }
    const learned = 'did ' + (res.handle || '?') + ' (' + (res.verb || '?') + ') for want: ' + pick.want;
    const marked = leisure.markPursued(pick.want, { note: learned });
    if (!marked || marked.ok !== true) {
        return {
            ok: false,
            want: pick.want,
            act: res.handle,
            verb: res.verb,
            learned,
            result: res.detail,
            reason: 'the act completed but the want was not marked pursued (' + ((marked && marked.reason) || 'refused') + ')'
        };
    }
    return { ok: true, want: pick.want, act: res.handle, verb: res.verb, learned, result: res.detail };
}

module.exports = { seedWants, pursueOne, DEFAULT_WANTS };
