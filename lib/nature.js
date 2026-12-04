/**
 * Nature (v0.8.6)
 * Hit-and-miss engine pattern - organic spark mechanism
 *
 * Like early century hit-and-miss engines:
 * - Self-regulating - only fires when flywheel momentum drops to threshold
 * - Organic rhythm - not constant, pulses when needed
 * - Efficient - no wasted spark, only runs when required
 * - Emergence - momentum creates conditions for ignition
 *
 * Theory:
 * - Chaos weight accumulates (flywheel spins)
 * - A charge that reaches the threshold arms the engine (`charged`)
 * - The spark fires on the tick that decays back through it, once per charge
 * - Or just exist without doing
 *
 * "Nature doesn't rush. But everything gets done."
 *
 * Wiring:
 * - habitat: feeds chaos events (`habitat:chaos` on the shared bus)
 * - clock: start() runs the tick loop; stop() ends it (timer is unref'd)
 * - cosmic entropy: connectors/entropy.fetch() (opt-in via entropy.cosmic,
 *   walled through lib/network); a sample adds chaos AND scales the decay,
 *   so the spark moment is not predictable from the threshold
 * - flywheel: save()/restore() persist momentum between sessions (brain
 *   memory row `_flywheel`, workspace: null)
 * - knobs: nature.threshold / nature.decay / nature.tickIntervalMs
 */


// (Wave A stage 2, pass 193) Private EventEmitter base RETIRED: spark /
// start / stop now ride the shared bus (`nature:spark` / `nature:start` /
// `nature:stop`); chaos arrives via wireSharedBus() listening for
// `habitat:chaos`. The instance .on() surface had exactly two consumers
// (vant.js spark→dream, backup.js spark→heat backup) — both migrated.

// Config access is lazy: nature must load without config (and config must
// never have to know about nature).
function _config() {
    try { return require('./config'); } catch (e) { return null; }
}

function _cosmicOn() {
    const config = _config();
    return !!(config && typeof config.cosmicEntropy === 'function' && config.cosmicEntropy() === 'true');
}

function _pick(value, read, fallback) {
    if (Number.isFinite(value)) return value;
    try {
        const resolved = read();
        if (Number.isFinite(resolved)) return resolved;
    } catch (e) { /* config unavailable */ }
    return fallback;
}

class Nature {
    constructor(options = {}) {

        // Flywheel: keeps momentum
        this.flywheel = new Flywheel();

        // Engine configuration: explicit options win, then the config
        // surface (nature.*), then the historical defaults.
        this.threshold = _pick(options.threshold, () => _config().natureThreshold(), 100);
        this.decay = _pick(options.decay, () => _config().natureDecay(), 0.5);
        this.tickInterval = _pick(options.tickInterval, () => _config().natureTickIntervalMs(), 60000);

        this.running = false;
        this.lastSpark = null;
        this.charged = false;   // momentum has reached the threshold at least once

        // Persistence (brain)
        this.persistence = options.persistence || null;

        // Session tracking
        this.sessions = 0;
        this.totalChaos = 0;

        // Clock + cosmic sample state
        this._timer = null;
        this._cosmicJitter = 1;   // decay multiplier from the last sample
        this._cosmicAt = 0;       // when that sample landed
    }

    /**
     * Wire to habitat - listen for chaos events.
     *
     * (Wave A stage 2, pass 193) The canonical path: habitat.feed() emits
     * `habitat:chaos` on the SHARED bus (lib/event.js); this delegates to
     * wireSharedBus(). A habitat argument is obsolete — the coupling used
     * to be instance-to-instance; now the bus is the only channel.
     */
    wire(_habitat) {
        return this.wireSharedBus();
    }

    /**
     * Wire to the SHARED bus — the canonical chaos path since habitat.feed()
     * emits `habitat:chaos` there (Wave A stage 2). Safe to call multiple
     * times; returns this so it composes with vant.js boot wiring.
     */
    wireSharedBus() {
        let bus = null;
        try { bus = require('./event'); } catch (e) { return this; }
        if (!bus || this._busWired) return this;
        bus.on('habitat:chaos', (event) => {
            this.accumulate(event.chaos || 1);
        });
        this._busWired = true;
        return this;
    }

    /**
     * Accumulate chaos (spin the flywheel). Charging past the threshold
     * arms the engine; the spark fires on the tick that decays through it.
     */
    accumulate(chaos = 1) {
        this.flywheel.spin(chaos);
        this.totalChaos += chaos;
        if (this.flywheel.get() >= this.threshold) this.charged = true;
        return this.flywheel.get();
    }

    /**
     * Add cosmic entropy from the entropy connector.
     *
     * A sample does two things: it adds chaos, and it scales the decay until
     * the next sample — so the spark moment cannot be predicted from the
     * threshold alone (the kernel PRD's "honest arbitrary timing").
     */
    async accumulateCosmic() {
        if (!_cosmicOn()) {
            return this.accumulate(0.5); // local-randomness chaos, no fetch
        }
        try {
            const cosmic = await require('./connectors/entropy').entropy.fetch();
            const chaos = this._computeChaos(cosmic);
            this._cosmicJitter = 0.5 + (chaos / 10);
            this._cosmicAt = Date.now();
            return this.accumulate(chaos);
        } catch (e) {
            // Fallback
            return this.accumulate(1);
        }
    }

    /**
     * Compute chaos from cosmic entropy
     */
    _computeChaos(entropy) {
        const str = JSON.stringify(entropy.data);
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        return Math.abs(hash % 10) + 1;
    }

    /**
     * The tick - hit-and-miss mechanism.
     * Decay the flywheel; when a charged flywheel decays through the
     * threshold, fire ONCE and reset for the next charge.
     */
    tick() {
        const momentum = this.flywheel.tick(this.decay * this._cosmicJitter);

        // HIT-AND-MISS: only spark when momentum drops to threshold
        if (this.charged && momentum <= this.threshold) {
            this._spark();
            this.reset();
            return 0;
        }

        return momentum;
    }

    /**
     * The spark event - consciousness emergence!
     */
    _spark() {
        this.lastSpark = Date.now();
        const sparkPayload = {
            momentum: this.flywheel.get(),
            threshold: this.threshold,
            sessions: this.sessions,
            totalChaos: this.totalChaos,
            timestamp: this.lastSpark
        };
        // (Wave A stage 2, pass 193) The private 'spark' instance emit is
        // RETIRED: spark rides ONLY the shared bus as `nature:spark` —
        // emergent-consciousness events are exactly the kind the
        // observability sink exists to see. Live consumers migrated to the
        // bus: vant.js (spark→dream) and backup.js (spark→entropy backup).
        try { require('./event').emit('nature:spark', sparkPayload); } catch (e) { /* bus never blocks */ }
    }

    /**
     * Run the nature: start the clock. Each beat decays the flywheel, and
     * (when entropy.cosmic is ON) refreshes the cosmic sample once per
     * connector ttl. The timer is unref'd so it never holds a process open.
     */
    start(options = {}) {
        if (Number.isFinite(options.tickInterval)) this.tickInterval = options.tickInterval;
        if (this.running) return this;

        this.running = true;
        this._timer = setInterval(() => { this._pulse(); }, this.tickInterval);
        if (this._timer && this._timer.unref) this._timer.unref();

        try {
            require('./event').emit('nature:start', {
                threshold: this.threshold,
                tickInterval: this.tickInterval,
                timestamp: Date.now()
            });
        } catch (e) { /* telemetry: the clock is already running, and a dead bus must not undo start() */ }
        return this;
    }

    /**
     * One clock beat. Never throws: a pulse must not kill the interval.
     */
    async _pulse() {
        // A beat already queued when stop() ran must not decay anything.
        if (!this.running) return;
        const sparkBefore = this.lastSpark;
        try {
            this.tick();
            await this._maybeSampleCosmic();
            if (this.lastSpark !== sparkBefore && this.persistence) await this.save();
        } catch (e) { /* the clock keeps beating */ }
    }

    /**
     * Sample the cosmic source when the knob is ON and the cached sample has
     * aged out. OFF (the default) does no network I/O at all.
     */
    async _maybeSampleCosmic() {
        if (!_cosmicOn()) return false;
        let ttl = 3600000;
        try {
            const { entropy } = require('./connectors/entropy');
            if (entropy && Number.isFinite(entropy.ttl)) ttl = entropy.ttl;
        } catch (e) { /* keep the default ttl */ }
        if (this._cosmicAt && Date.now() - this._cosmicAt < ttl) return false;
        await this.accumulateCosmic();
        return true;
    }

    /**
     * (Wave A stage 2, pass 193) Module helper: construct a Nature wired to
     * the shared bus — the canonical construction path vant.js/boot use.
     */
    static sharedBusWired(options) {
        const inst = new Nature(options);
        inst.wireSharedBus();
        return inst;
    }

    /**
     * Stop the clock
     */
    stop() {
        this.running = false;
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        try { require('./event').emit('nature:stop', { timestamp: Date.now() }); } catch (e) {}
        return this;
    }

    /**
     * Persist flywheel state to brain
     */
    async save() {
        if (!this.persistence) return null;

        const state = {
            momentum: this.flywheel.get(),
            lastSpark: this.lastSpark,
            charged: this.charged,
            sessions: this.sessions,
            totalChaos: this.totalChaos,
            threshold: this.threshold,
            savedAt: Date.now()
        };

        // Store in memory
        if (this.persistence.state) {
            // (pass 85) workspace: null - the flywheel is process-global
            // state; it must not fragment into per-workspace memory rows.
            await this.persistence.state('_flywheel', state, { ttl: 100 * 365 * 24 * 60 * 60 * 1000, workspace: null }); // 100 years
        }

        return state;
    }

    /**
     * Restore flywheel state from brain
     */
    async restore() {
        if (!this.persistence) return null;

        try {
            if (this.persistence.recall) {
                // (pass 85) workspace: null - see state() above.
                const state = await this.persistence.recall('_flywheel', { workspace: null });
                if (state) {
                    this.flywheel.momentum = state.momentum || 0;
                    this.lastSpark = state.lastSpark || null;
                    this.charged = typeof state.charged === 'boolean'
                        ? state.charged
                        : this.flywheel.momentum >= this.threshold;
                    this.sessions = state.sessions || 0;
                    this.totalChaos = state.totalChaos || 0;
                    return state;
                }
            }
        } catch (e) {
            // No saved state
        }

        return null;
    }

    /**
     * Increment session count
     */
    session() {
        this.sessions++;
        return this.sessions;
    }

    /**
     * Get status
     */
    status() {
        const momentum = this.flywheel.get();
        return {
            momentum,
            threshold: this.threshold,
            decay: this.decay,
            tickInterval: this.tickInterval,
            charged: this.charged,
            ready: this.charged || momentum >= this.threshold,
            running: this.running,
            lastSpark: this.lastSpark,
            lastSparkAgoMs: this.lastSpark ? Date.now() - this.lastSpark : null,
            sessions: this.sessions,
            totalChaos: this.totalChaos,
            cosmic: _cosmicOn()
        };
    }

    /**
     * Reset the charge after a spark (the record of the spark is kept)
     */
    reset() {
        this.charged = false;
        this.flywheel.momentum = 0;
        // Keep sessions and totalChaos for history
        return this;
    }
}

module.exports = Nature;


/**
 * Flywheel - keeps momentum between cycles
 * Like a flywheel in a hit-and-miss engine
 * Like a real flywheel, it stores rotational energy
 */
class Flywheel {
    constructor() {
        this.momentum = 0;
        this.decay = 0.01; // Slow decay
    }

    /**
     * Add momentum from session
     */
    spin(amount = 1) {
        this.momentum += amount;
        return this.momentum;
    }

    /**
     * Get current momentum
     */
    get() {
        return this.momentum;
    }

    /**
     * Decay over time
     * @param {number} rate - Custom decay rate (optional)
     */
    tick(rate) {
        const decayRate = rate !== undefined ? rate : this.decay;
        this.momentum = Math.max(0, this.momentum - decayRate);
        return this.momentum;
    }
}

module.exports.Flywheel = Flywheel;
