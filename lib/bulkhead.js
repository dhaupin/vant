/**
 * Vant bulkhead isolation (vant#620)
 *
 * `lib/qos.js` has the primitive: a `Bulkhead` that caps concurrency and queues
 * the rest. What it does NOT have is a queue cap - `run()` queues forever, and
 * the queue is a list of closures, so its memory is whatever the caller sends.
 * One wedged provider then turns "the provider is slow" into "the process is
 * out of memory", which is the failure a bulkhead exists to prevent.
 *
 * So this module does not write a second primitive. It wraps the existing one,
 * one instance per surface, and adds the three things the registry needs:
 *
 *   1. a bounded queue per surface, with a typed shed (`E_SHED`) when it fills,
 *   2. counts (admitted / shed / completed / failed) a metrics reader can use,
 *   3. the guarantee the registry exists for: FOUR separate semaphores. A
 *      registry that hands every surface the same `Bulkhead` looks isolated in
 *      review and shares one queue at runtime; `tests/bulkhead.test.js` P1 and
 *      P10 fail on exactly that.
 *
 * What is NOT here: the call sites. No provider call, mesh send, storage write
 * or webhook delivery goes through this registry yet. `docs/operations/bulkheads.md`
 * lists every measured call site and its file:line.
 */

'use strict';

const errors = require('./error');
const { Bulkhead: QosBulkhead } = require('./qos');

/** The one refusal code a saturated surface returns. */
const SHED_CODE = 'E_SHED';

/**
 * The four surfaces, with caps that carry a reason.
 *
 * `concurrency` is how many calls may be in flight; `queue` is how many may
 * WAIT before the next call sheds. Both are per surface, and the numbers come
 * from what saturating the surface would do - not from a round-number habit.
 */
const SURFACES = Object.freeze({
    // Provider calls are the slow external round trip (a chat or embed request
    // that holds a socket, a response stream and a timer for seconds). 8 in
    // flight keeps the socket table and memory bounded under a burst and still
    // lets a single agent's parallel tool calls proceed without queueing. 32
    // waiting covers a burst of 40; the 41st sheds, which is cheaper than an
    // unbounded queue whose every entry pins a payload.
    provider: Object.freeze({ concurrency: 8, queue: 32 }),

    // A mesh send is small, but a wedged peer holds its slot until the
    // transport timeout (~10s in lib/network.js). 8 slots tolerate 8 wedged
    // peers before the shed appears, and 16 waiting absorbs a re-announce.
    mesh: Object.freeze({ concurrency: 8, queue: 16 }),

    // Storage is local disk: fast, but the device queue is real. 16 slots keep
    // it busy without piling up positions. The queue is the largest of the four
    // (64) because a shed here is the worst of the four - a shed write is a
    // lost write - and the payloads are small.
    storage: Object.freeze({ concurrency: 16, queue: 64 }),

    // Webhook targets are third-party URLs the operator does not control. A
    // slow or hostile endpoint holds its slot for the full timeout, so
    // concurrency stays at 4: one bad consumer must not eat the outbound pool.
    // 32 waiting lets a batch ride out a slow consumer instead of shedding it.
    webhooks: Object.freeze({ concurrency: 4, queue: 32 })
});

/**
 * One named surface: the shared primitive plus a bounded queue and counts.
 */
class SurfaceBulkhead {
    constructor(name, spec) {
        if (!name || typeof name !== 'string') {
            throw new errors.VantError('bulkhead: a surface name is required', {
                code: 'E_BULKHEAD_INPUT', retryable: false
            });
        }
        if (!spec || !Number.isInteger(spec.concurrency) || spec.concurrency < 1
            || !Number.isInteger(spec.queue) || spec.queue < 0) {
            throw new errors.VantError('bulkhead: ' + name + ' needs integer concurrency (>=1) and queue (>=0)', {
                code: 'E_BULKHEAD_INPUT', retryable: false
            });
        }
        this.name = name;
        this.spec = spec;
        // Its OWN semaphore. Never pass one in from another surface.
        this._bh = new QosBulkhead({ concurrency: spec.concurrency });
        this._queued = 0;
        this._counts = { admitted: 0, shed: 0, completed: 0, failed: 0 };
    }

    get concurrency() { return this.spec.concurrency; }
    get queueCap() { return this.spec.queue; }

    /** Calls waiting for a slot right now. */
    depth() { return this._queued; }

    /** Calls in flight right now (read from the primitive, not a copy). */
    running() { return this._bh.getStatus().state.running; }

    isFull() { return this._bh.isFull(); }

    _refusal() {
        // (round 119) no explicit statusCode here: E_SHED is classified by the
        // one status table (429, the shed class the REST door answers and the
        // Retry-After rule of 1s names), and the VantError constructor derives
        // its statusCode field from that table. An explicit 503 in this object
        // used to disagree with httpStatusFor(error) === 429.
        return new errors.VantError(
            SHED_CODE + ': ' + this.name + ' bulkhead saturated ('
                + this.spec.concurrency + ' running, ' + this.spec.queue + ' queued)',
            {
                code: SHED_CODE,
                retryable: true,
                details: {
                    surface: this.name,
                    concurrency: this.spec.concurrency,
                    queueCap: this.spec.queue,
                    depth: this._queued
                }
            }
        );
    }

    /**
     * Run `fn` through the surface. Returns fn's result, rethrows fn's error,
     * and refuses with `E_SHED` (counted) when the queue is full.
     */
    async run(fn) {
        if (typeof fn !== 'function') {
            throw new errors.VantError('bulkhead.run: a function is required', {
                code: 'E_BULKHEAD_INPUT', retryable: false
            });
        }
        const willQueue = this._bh.isFull();
        if (willQueue && this._queued >= this.spec.queue) {
            this._counts.shed++;
            throw this._refusal();
        }
        this._counts.admitted++;
        if (willQueue) this._queued++;
        const self = this;
        try {
            const result = await this._bh.run(function () {
                if (willQueue) self._queued--;
                return fn();
            });
            this._counts.completed++;
            return result;
        } catch (e) {
            this._counts.failed++;
            throw e;
        }
    }

    stats() {
        return Object.freeze({
            surface: this.name,
            concurrency: this.spec.concurrency,
            queueCap: this.spec.queue,
            running: this.running(),
            queued: this._queued,
            admitted: this._counts.admitted,
            shed: this._counts.shed,
            completed: this._counts.completed,
            failed: this._counts.failed
        });
    }
}

/**
 * The named set. Every surface gets its own `SurfaceBulkhead`, and therefore
 * its own semaphore and its own queue.
 */
class BulkheadRegistry {
    constructor(surfaces = SURFACES) {
        this._surfaces = new Map();
        for (const name of Object.keys(surfaces)) {
            this._surfaces.set(name, new SurfaceBulkhead(name, surfaces[name]));
        }
    }

    names() { return Array.from(this._surfaces.keys()); }

    get(name) {
        const b = this._surfaces.get(name);
        if (!b) {
            throw new errors.VantError(
                'bulkhead: unknown surface "' + String(name).slice(0, 40) + '" (known: '
                    + this.names().join(', ') + ')',
                {
                    code: 'E_BULKHEAD_UNKNOWN_SURFACE', retryable: false,
                    details: { requested: String(name).slice(0, 40), known: this.names() }
                }
            );
        }
        return b;
    }

    run(name, fn) { return this.get(name).run(fn); }

    /** Counts for every surface. Label values are the four fixed names only. */
    counts() {
        const out = {};
        for (const [name, b] of this._surfaces) out[name] = b.stats();
        return Object.freeze(out);
    }

    /** One number a dashboard can alert on: every shed since boot. */
    shedTotal() {
        let total = 0;
        for (const [, b] of this._surfaces) total += b.stats().shed;
        return total;
    }
}

let _default = null;

/** The process-wide registry. Created on first use. */
function registry() {
    if (!_default) _default = new BulkheadRegistry();
    return _default;
}

/** Run through a named surface of the process-wide registry. */
function run(name, fn) { return registry().run(name, fn); }

/** The process-wide counts, for a posture-metrics reader. */
function counts() { return registry().counts(); }

module.exports = {
    SHED_CODE,
    SURFACES,
    SurfaceBulkhead,
    BulkheadRegistry,
    registry,
    run,
    counts
};
