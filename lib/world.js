'use strict';

/**
 * The world lane (L1): one vant session over a gamestruct door.
 *
 * The composition (synmergia `labs/prd-agent-lane.md`): vant is the BRAIN,
 * gamestruct the BRIDGE, synmergia the WORLD. One turn is one act:
 *
 *   observe -> decide -> act -> drain the ring -> record
 *
 * The world owns the clock (its frame), so the cursor is the resume token and
 * a brain never sleeps a fixed interval to "wait". The tree is read every
 * turn, never cached: the world owns state, the brain owns intent.
 *
 * L1 GUARD: the door's sign-off gate covers `AgentCoordinator.delegate` only,
 * so a gated verb sent to `/act` would execute today (L2 moves the gate onto
 * the act path, gamestruct SPEC N35). Until then this session refuses a gated
 * verb locally and says why: the brain never spends blind.
 */

const fs = require('fs');
const path = require('path');
const leisure = require('./leisure');
const { connect } = require('./adapters/synmergia');

/** Verbs consequential enough that a human signs off (synmergia's own list). */
const GATED_VERBS = Object.freeze(['trade', 'drop', 'destroy', 'spend', 'purchase', 'sell']);

/** The L1 refusal text. L2 replaces it with the door's own N35 refusal. */
const GATE_REASON = 'awaiting approval: the sign-off gate is not on the door\'s act path yet (L1 guard; L2 moves it onto /act)';

const DEFAULT_LOG_DIR = path.join('.vant', 'world');
const DEFAULT_WANT = 'look around the zone I am standing in';

/** How long one turn waits for a world that streams its content (`ready:false`). */
const DEFAULT_READY_MS = 15000;

/** How many consecutive transport failures one run survives before giving up. */
const DEFAULT_RECONNECT_TRIES = 2;
/** Backoff between reconnect attempts (`base * attempt`, so 150/300 ms by default). */
const DEFAULT_RECONNECT_BACKOFF_MS = 150;

/**
 * A TRANSPORT refusal is the door being gone, not the world saying no. The
 * adapter turns a dropped socket into `{ ok:false, reason:'unreachable: ...' }`
 * and a hung door into `did not answer within <n> ms`; only those earn a
 * reconnect. A world that answers a real refusal ends the run as before.
 */
const TRANSPORT_REFUSAL = /unreachable|did not answer within|circuit open|socket hang up|ECONN|ETIMEDOUT|Request timeout|Timeout after/i;

function isTransportRefusal(reason) {
    return TRANSPORT_REFUSAL.test(String(reason || ''));
}

function _sleep(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

let _session = null;

/** True when a verb needs a human's nod. */
function isGated(verb) {
    return GATED_VERBS.includes(String(verb || '').trim().toLowerCase());
}

function _stamp(date) {
    return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Open a session on a door. A bad door is a refusal, never a throw (the
 * adapter's constructor is typed; this wraps it into `{ ok:false, reason }`).
 *
 * @param {object} config { door, token?, principal?, log?, logDir?, timeoutMs? }
 * @returns {{ok:boolean, session?:object, reason?:string}}
 */
function open(config = {}) {
    let world;
    try {
        world = connect({
            door: config.door,
            token: config.token,
            timeoutMs: config.timeoutMs,
            // The read/write retry split (#499) is a transport concern; a
            // session only passes the knobs through.
            readRetries: config.readRetries,
            retryBackoffMs: config.retryBackoffMs,
        });
    } catch (e) {
        return { ok: false, reason: (e && e.message) || String(e) };
    }

    let log = config.log || null;
    if (!log) {
        const dir = config.logDir || DEFAULT_LOG_DIR;
        try {
            fs.mkdirSync(dir, { recursive: true });
            const host = String(world.host || 'door').replace(/[^a-zA-Z0-9.-]/g, '_');
            log = path.join(dir, host + '-' + _stamp(new Date()) + '.jsonl');
        } catch (e) {
            log = null; // a session that cannot write a log is still a session
        }
    }

    const session = {
        world,
        door: world.door,
        principal: config.principal || '',
        log,
        cursor: null,
        ready: null,   // the door's own verdict on the last observe (null = not asked yet)
        waited: 0,     // turns that waited for `world_ready`
        turns: [],
        acts: 0,
        refusals: 0,
        // (#499) A drop is a reconnect, not a new session: `connected` is the
        // honest "we reached the world at least once" flag the exit code reads,
        // `drops` counts transport refusals and `reconnects` counts recoveries.
        connected: false,
        drops: 0,
        reconnects: 0,
        startedAt: new Date().toISOString(),
    };
    _session = session;
    return { ok: true, session };
}

/**
 * (round 59) Clear the circuit breaker for this session's door origin, so a
 * deliberate reconnect actually reaches the door. Feature-detected: a network
 * module without the seam leaves the breaker alone.
 */
function _rearmDoor(sess) {
    const url = sess && sess.door;
    if (!url) return;
    const net = require('./network');
    if (typeof net.resetCircuit === 'function') net.resetCircuit(url);
}

/** The process's current session (one brain, one door at a time in L1). */
function session() {
    return _session;
}

function _record(sess, entry) {
    const line = Object.assign({ ts: new Date().toISOString(), turn: sess.turns.length + 1 }, entry);
    sess.turns.push(line);
    if (entry.kind === 'act' && entry.ok) sess.acts += 1;
    if (!entry.ok) sess.refusals += 1;
    if (sess.log) {
        try {
            fs.appendFileSync(sess.log, JSON.stringify(line) + '\n');
        } catch (e) {
            // A log that cannot write must not stop the lane; the turn is
            // still in `session.turns` and the caller sees the record.
        }
    }
    return line;
}

/** Read the ring since the cursor and move the cursor forward. */
async function drain(sess) {
    let res;
    try {
        res = await sess.world.events(sess.cursor === null ? undefined : sess.cursor);
    } catch (e) {
        // (round 70) A transport throw from the ring read escaped turn() and
        // then run(): the loop's own contract is to STOP honestly on a dead
        // door, not to hand the caller a raw throw. The adapter turns its own
        // transport failures into { ok:false, reason:'unreachable: …' }, so
        // this is the seam for a foreign world that does not.
        return { ok: false, threw: true, reason: 'unreachable: ' + ((e && e.message) || String(e)) };
    }
    if (res && typeof res.frame === 'number') sess.cursor = res.frame;
    return res;
}

/**
 * A world that streams its content says so (`ready:false`) and offers
 * `world_ready` as a predicate. A brain that acts into a half-built world reads
 * "gone or disabled" and blames itself, so the wait happens here, before any
 * act is spent. A door that does not publish `ready` at all is an older door
 * and is taken at its word.
 */
async function _awaitReady(sess, obs, opts = {}) {
    if (!obs || obs.ready !== false) return { ok: true };
    const budget = Number.isFinite(opts.readyMs) ? opts.readyMs : DEFAULT_READY_MS;
    const res = await sess.world.waitFor({ world_ready: true }, budget);
    if (res && res.ok !== false) return { ok: true, waited: true };
    return {
        ok: false,
        reason: 'the world is still dressing (' + ((res && res.reason) || 'no answer') + '); no act was spent',
    };
}

/** Act once, through the L1 guard. */
async function _act(sess, move) {
    const handle = String((move && move.handle) || '').trim();
    const verb = String((move && move.verb) || '').trim();
    if (!handle || !verb) {
        return _record(sess, { kind: 'act', ok: false, reason: 'act: a handle and a verb are required' });
    }
    if (isGated(verb)) {
        return _record(sess, {
            kind: 'act', ok: false, gated: true, handle, verb, reason: GATE_REASON,
        });
    }
    // The cursor is NOT advanced from the act's frame: the act's own event
    // lands in the next drain, so the ring is never skipped over.
    let res;
    try {
        res = await sess.world.act(handle, verb, move.value, { principal: sess.principal });
    } catch (e) {
        // (round 70) A write that throws has an UNKNOWN outcome - the door may
        // have performed it. Record it as a failure and NEVER as transport, so
        // run() does not retry a write (#499: a write is never repeated).
        return _record(sess, {
            kind: 'act', ok: false, handle, verb, transport: false,
            reason: 'the world threw instead of answering (' + ((e && e.message) || String(e)) + '); the act\'s outcome is unknown and is not retried',
        });
    }
    // (round 70) Only an explicit ok:false was a refusal. `!(res && res.ok ===
    // false)` graded an answer that carried NO verdict at all as a landed act:
    // a door that answered nothing read as a success.
    const ok = !!(res && res.ok !== false);
    return _record(sess, {
        kind: 'act', ok, handle, verb,
        reason: ok ? undefined : ((res && res.reason) || 'the world answered nothing (no verdict)'),
        detail: ok && res ? (res.detail || res.message) : undefined,
    });
}

/**
 * Let gamestruct choose the act (its `pursueOne`), with this lane's guard
 * wrapped around the act. The choice stays in gamestruct: no second
 * affordance model here.
 */
async function _pursue(sess, opts) {
    const { pursueOne } = await import('gamestruct/adapters/vant');
    const view = {
        observe: async () => ({ ok: true, nodes: await sess.world.nodes() }),
        act: async (id, verb, value) => {
            if (isGated(verb)) return { ok: false, reason: GATE_REASON, gated: true };
            return sess.world.act(id, verb, value, { principal: sess.principal });
        },
    };
    const pick = opts.want && String(opts.want).trim()
        ? { want: String(opts.want).trim() }
        : (leisure.suggest() || { want: DEFAULT_WANT });
    const res = await pursueOne(view, { want: pick.want, role: opts.role, not: opts.not, verb: opts.verb });
    // pursueOne reports a refused act as `detail` (it keeps the handle/verb so
    // the caller sees what was attempted); a refusal is data either way.
    const refused = res && res.detail && res.detail.ok === false ? res.detail : null;
    if (!res || res.ok === false) {
        return _record(sess, {
            kind: 'act', ok: false, want: pick.want,
            gated: !!(refused && refused.gated),
            handle: res && res.handle, verb: res && res.verb,
            reason: (res && res.reason) || (refused && refused.reason) || 'nothing to do here',
        });
    }
    return _record(sess, {
        kind: 'act', ok: true, want: pick.want, handle: res.handle, verb: res.verb,
        detail: 'did ' + res.verb + ' on ' + (res.name || res.handle),
    });
}

/**
 * One turn: observe, drain the ring, then act (an explicit move, or
 * gamestruct's choice for a want). At most one act per turn.
 *
 * @param {object} sess a session from `open()`
 * @param {object} [opts] { move?{handle,verb,value}, want?, verb?, role?, not? }
 * @returns {Promise<object>} the turn record (also appended to the session)
 */
async function turn(sess, opts = {}) {
    if (!sess || !sess.world) {
        return { kind: 'turn', ok: false, reason: 'turn: a session is required' };
    }
    const obs = await sess.world.observe({ principal: sess.principal });
    if (!obs || obs.ok === false) {
        const reason = (obs && obs.reason) || 'the world could not be observed';
        const transport = isTransportRefusal(reason);
        if (transport) sess.drops += 1;
        return _record(sess, { kind: 'observe', ok: false, transport, reason });
    }
    sess.connected = true;
    sess.ready = obs.ready === true;
    const ring = await drain(sess);
    if (ring && ring.ok === false) {
        // (round 70) The ring read was REFUSED and the answer was dropped: the
        // turn went on to act blind and recorded ok:true. The world owns state,
        // so a brain that cannot see what changed must not spend an act on a
        // guess (the _awaitReady law: no act was spent).
        const reason = 'the ring read was refused (' + ((ring && ring.reason) || 'no reason given') + '); no act was spent';
        const transport = isTransportRefusal((ring && ring.reason) || '');
        if (transport) sess.drops += 1;
        return _record(sess, { kind: 'drain', ok: false, transport, reason });
    }
    const ready = await _awaitReady(sess, obs, opts);
    if (!ready.ok) {
        return _record(sess, { kind: 'observe', ok: false, reason: ready.reason });
    }
    if (ready.waited) sess.waited += 1;
    if (opts.move) return _act(sess, opts.move);
    return _pursue(sess, opts);
}

/**
 * Run up to `steps` turns. The loop stops honestly: on a gated move (L1),
 * on a hard refusal (nothing to do, a dead door), or when the budget runs out.
 *
 * @param {object} sess
 * @param {object} [opts] { steps?, move?, want?, verb?, role?, not? }
 * @returns {Promise<{ok:boolean, turns:object[], status:object}>}
 */
async function run(sess, opts = {}) {
    const steps = Number.isFinite(opts.steps) ? Math.max(1, Math.floor(opts.steps)) : 5;
    const maxReconnects = Number.isFinite(opts.reconnectTries)
        ? Math.max(0, Math.floor(opts.reconnectTries))
        : DEFAULT_RECONNECT_TRIES;
    const backoffBase = Number.isFinite(opts.reconnectBackoffMs)
        ? Math.max(0, opts.reconnectBackoffMs)
        : DEFAULT_RECONNECT_BACKOFF_MS;
    const turns = [];
    let streak = 0;      // consecutive transport drops in the current streak
    let taken = 0;       // productive turns spent from the step budget
    while (taken < steps) {
        const t = await turn(sess, opts);
        turns.push(t);
        if (t.gated) break;
        if (t.ok) {
            // A door that came back is a reconnect: the cursor was kept, so
            // the session resumed rather than restarting. Count it once per
            // recovered streak.
            if (streak > 0) {
                sess.reconnects += 1;
                streak = 0;
            }
            taken += 1;
            continue;
        }
        // Only a transport refusal earns a retry, and only within the budget;
        // every attempt was already recorded as a turn above.
        if (t.transport && streak < maxReconnects) {
            streak += 1;
            // (round 59) Re-arm the door's circuit breaker before the scheduled
            // retry: N drops trip the breaker's threshold, and it would then
            // refuse the very attempt meant to notice the door is back, so a
            // transient outage could never be recovered in the same session.
            // The reconnect budget below still bounds how often this happens.
            _rearmDoor(sess);
            await _sleep(backoffBase * streak);
            continue;
        }
        break;
    }
    return {
        ok: turns.some((t) => t.kind === 'act' && t.ok),
        turns,
        connected: sess.connected === true,
        reconnects: sess.reconnects,
        status: status(sess),
    };
}

/** The session's state, safe to print or hand back over MCP. */
function status(sess = _session) {
    if (!sess) return { ok: false, reason: 'world: no session' };
    return {
        ok: true,
        door: sess.door,
        principal: sess.principal,
        log: sess.log,
        cursor: sess.cursor,
        ready: sess.ready,
        waited: sess.waited,
        turns: sess.turns.length,
        acts: sess.acts,
        refusals: sess.refusals,
        connected: sess.connected === true,
        drops: sess.drops || 0,
        reconnects: sess.reconnects || 0,
        startedAt: sess.startedAt,
        gated: GATED_VERBS.slice(),
    };
}

module.exports = {
    open,
    session,
    turn,
    run,
    drain,
    status,
    isGated,
    isTransportRefusal,
    GATED_VERBS,
    GATE_REASON,
    DEFAULT_WANT,
    DEFAULT_LOG_DIR,
    DEFAULT_READY_MS,
    DEFAULT_RECONNECT_TRIES,
    DEFAULT_RECONNECT_BACKOFF_MS,
};
