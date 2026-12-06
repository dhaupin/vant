'use strict';

/**
 * Synmergia Adapter — Vant's world-side client for the gamestruct lane.
 *
 * The composition law (vant#363): Vant is the BRAIN, Synmergia is the WORLD,
 * gamestruct is the BRIDGE between them. gamestruct owns the transport: its
 * reference `DoorClient` (`gamestruct/adapters/vant`) drives any door through
 * the four primitives (observe / act / wait_for / events), and its synmergia
 * world adapter supplies `doorNodes()`, the ONE normalizer that folds the
 * door's flat `actions[]` into the SPEC node shape.
 *
 * This file is the vant-side SEAM, not a second transport. It wraps
 * `DoorClient` and adds only what is vant's:
 *   - the SSRF wall. `DoorClient` takes an injected `fetch` (SPEC N25); we
 *     pass vant's own `lib/network.fetch` so every door request rides the
 *     same IP wall, DNS-rebinding refusal, and circuit breaker as the relay
 *     hop and the crew bus. A literal loopback door has no DNS to rebind, so
 *     it skips the domain check; a remote door keeps the full wall.
 *   - the door's OWN `/coord` multi-agent extension (register / delegate /
 *     step), which is not one of the four primitives.
 *   - the retry split (vant#499). A door keeps no per-connection state, so a
 *     dropped socket is a reconnect, not a lost session. Reads are idempotent
 *     and safe to repeat; a write that timed out may already have happened, so
 *     it is never replayed. The split lives at the transport wall below.
 *
 * Vant is CommonJS and gamestruct is ESM; the ESM modules are loaded with a
 * cached dynamic `import()` (gamestruct is zero-dependency, so this pulls in
 * nothing but itself).
 *
 * Zero networking of its own: every byte leaves through `lib/network.fetch`.
 *
 * Usage:
 *   const synmergia = require('./adapters/synmergia');
 *   const world = synmergia.connect({ door: 'http://127.0.0.1:3789', token: process.env.SYN_AGENT_TOKEN });
 *   const snap = await world.observe();
 *   await world.act('world:wolf_7', 'activate');
 *   const shot = await world.see({ label: 'login' });
 *
 * A multi-agent world (synmergia's agent-play lane) seats more than one body
 * behind one door. A `principal` names WHICH body a primitive drives: absent
 * or '' is the local seat (the human), a handle is that agent's body. It rides
 * the door's own wire (`?principal=` on /observe, a top-level `principal` on
 * /act), so it needs no gamestruct release - the seam passes it through and
 * leaves every other call on the reference DoorClient.
 *
 *   const agent = await world.observe({ principal: 'rook' });
 *   await world.act('world:wolf_7', 'activate', { sprint: true }, { principal: 'rook' });
 */

const network = require('../network');
const errors = require('../error');

const DEFAULT_TIMEOUT_MS = 10000;

/**
 * THE RETRY SPLIT (vant#499).
 *
 *   observe / events           -> 2 retries (3 attempts), 150/300 ms backoff
 *   act / wait_for / see / coord -> exactly one attempt, ever
 *
 * `see` is a GET but not a read of world state: a capture can be expensive and
 * stateful on the door, and the issue names it in the single-attempt set. So
 * the split keys on the ROUTE, never on the HTTP method. Living at the
 * transport means the rule holds for the reference DoorClient's calls and for
 * this seam's own `/coord` and principal routes alike.
 */
const DEFAULT_READ_RETRIES = 2;
const DEFAULT_RETRY_BACKOFF_MS = 150;
const READ_ROUTES = new Set(['/observe', '/events']);
/** The wall's own refusals: a decision, not transport noise. Never retry. */
const WALL_REFUSAL = /domain not allowed|DNS rebinding blocked|capability not allowed|too many redirects|invalid redirect/i;
/** A failure that came from the wire or the clock: worth one more READ. */
const TRANSIENT = /ECONN|ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|Request timeout|Timeout after|HTTP 5\d\d/i;

function _sleep(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** Only the door's read routes are repeatable (route, not method - see above). */
function _isReadRoute(url) {
    try { return READ_ROUTES.has(new URL(url).pathname); } catch (e) { return false; }
}

/** Is this failure transient, or a wall verdict that a retry cannot change? */
function _isTransient(err) {
    if (!err) return false;
    const text = String(err.message || err);
    if (WALL_REFUSAL.test(text)) return false;
    return TRANSIENT.test(text) || TRANSIENT.test(String(err.code || ''));
}

/**
 * A literal loopback door has no DNS to rebind, so it skips the domain check
 * (a remote door keeps the full wall). `new URL().hostname` yields an IPv6
 * literal WITH brackets (`[::1]`), and any 127/8 address is loopback, not just
 * 127.0.0.1 - miss either and the wall refuses the door outright.
 */
function _isLoopbackHost(host) {
    if (!host) return false;
    let h = String(host).toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1); // IPv6 literal
    if (h === 'localhost' || h === '::1') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** The door's refusal statuses, read as data instead of a bare `HTTP <n>` (SPEC N26). */
const REFUSAL_STATUS = [401, 403, 404, 408, 409];

function _vantErr(msg, code) {
    return new errors.VantError(msg, { code: code || errors.CODES.UNKNOWN, retryable: false });
}

/** A row a brain can drive: it carries at least one verb (SPEC N8/N9). */
function _actionable(node) {
    return !!(node && Array.isArray(node.actions) && node.actions.length > 0);
}

/** Load (and cache) the gamestruct ESM modules once per process. */
let _esmPromise = null;
function _esm() {
    if (!_esmPromise) {
        _esmPromise = Promise.all([
            import('gamestruct/adapters/vant'),
            import('gamestruct/adapters/synmergia'),
        ]).then(([vant, syn]) => ({ DoorClient: vant.DoorClient, pursueOne: vant.pursueOne, doorNodes: syn.doorNodes }));
    }
    return _esmPromise;
}

/**
 * A door is the world's control surface. One instance holds one connection
 * to one door; the four primitives come from gamestruct's DoorClient.
 */
class SynmergiaWorld {
    constructor(config = {}) {
        const raw = String(config.door || '').trim();
        if (!raw) {
            throw _vantErr('synmergia.connect: a door URL is required', errors.CODES.VAF_INPUT_INVALID);
        }
        let parsed;
        try { parsed = new URL(raw); } catch (e) {
            throw _vantErr('synmergia: door is not a valid URL: ' + JSON.stringify(raw), 'E_SYNMERGIA_DOOR');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw _vantErr('synmergia: door scheme must be http or https (got ' + parsed.protocol + ')', 'E_SYNMERGIA_DOOR');
        }
        if (parsed.username || parsed.password) {
            throw _vantErr('synmergia: door URL must not carry credentials (user:pass@) - use the token option instead', 'E_SYNMERGIA_DOOR');
        }
        this.door = parsed.origin;
        this.host = parsed.hostname;
        this.isLoopback = _isLoopbackHost(this.host);
        // The token rides a header; it is never logged and never persisted here.
        this.token = config.token || process.env.SYN_AGENT_TOKEN || '';
        this.timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
        // The retry split (#499): reads get `readRetries` extra attempts.
        this.readRetries = Number.isFinite(config.readRetries)
            ? Math.max(0, Math.min(5, Math.floor(config.readRetries)))
            : DEFAULT_READ_RETRIES;
        this.retryBackoffMs = Number.isFinite(config.retryBackoffMs)
            ? Math.max(0, config.retryBackoffMs)
            : DEFAULT_RETRY_BACKOFF_MS;
        this.retries = 0; // read retries this client has taken (observability)
        this.internalPolicy = config.internalPolicy === 'privateLan' ? 'privateLan' : 'refuse';
        this.connected = false;
        this._client = null;
    }

    /**
     * The walled transport handed to DoorClient (SPEC N25). It is a
     * fetch-shaped function: DoorClient calls it and reads `.ok` / `.json()`,
     * so it must return a Response-shaped value. Everything rides
     * lib/network.fetch - the SSRF wall, DNS-rebinding refusal, circuit
     * breaker - and a refusal body (401/403/408/409) is read as data, never
     * collapsed into a generic transport error.
     */
    _walledFetch() {
        const self = this;
        return async function walledFetch(url, options = {}) {
            // THE RETRY SPLIT (#499): a read may be repeated, a write never is.
            // A write's single attempt lands on `throw lastError` exactly once,
            // where DoorClient records `unreachable: ...` and the brain spends
            // nothing twice.
            const attempts = _isReadRoute(url) ? self.readRetries + 1 : 1;
            let lastError = null;
            for (let attempt = 1; attempt <= attempts; attempt += 1) {
                try {
                    // DoorClient catches a transport throw and turns it into
                    // { ok:false, reason:'unreachable: ...' }.
                    const raw = await network.fetch(url, {
                        method: options.method || 'GET',
                        headers: options.headers,
                        body: options.body,
                        timeout: self.timeoutMs,
                        circuit: true,
                        cache: false,
                        // The adapter is vant acting (like the relay hop / crew bus):
                        // the per-call sandbox gate is not the authority here, the
                        // door's token is.
                        system: true,
                        // A literal loopback door has no DNS to rebind; a remote
                        // door keeps the full wall (domain check + DNS-rebinding).
                        skipDomainCheck: self.isLoopback,
                        internalPolicy: self.internalPolicy,
                        allowStatus: REFUSAL_STATUS,
                    });
                    return {
                        ok: true,
                        status: 200,
                        json: async () => {
                            if (!raw || !String(raw).trim()) return { ok: false, reason: 'the door returned an empty body' };
                            try { return JSON.parse(raw); }
                            catch (e) { return { ok: false, reason: 'the door returned a non-JSON body' }; }
                        },
                    };
                } catch (e) {
                    lastError = e;
                    // A wall verdict or a non-transient failure is final, and a
                    // write is never repeated: both break on the first catch.
                    if (attempt >= attempts || !_isTransient(e)) break;
                    self.retries += 1;
                    await _sleep(self.retryBackoffMs * attempt);
                }
            }
            throw lastError;
        };
    }

    /**
     * A session-level reconnect is a deliberate probe of a door this session
     * already reached, so it clears the transport breaker for that origin.
     * Never throws: a connector that cannot probe simply retries blind.
     */
    probeTransport() {
        try { return network.resetCircuit(this.door) === true; }
        catch (e) { return false; }
    }

    /** The DoorClient, built once. */
    async _ensure() {
        if (!this._client) {
            const { DoorClient, doorNodes } = await _esm();
            this._client = new DoorClient({
                url: this.door,
                token: this.token,
                fetch: this._walledFetch(),
                mapNodes: doorNodes,
            });
        }
        return this._client;
    }

    /** A cheap liveness probe: one observe() round-trip. */
    async connect() {
        const snap = await this.observe();
        this.connected = !!(snap && snap.ok !== false);
        return this.connected;
    }

    /**
     * observe(opts) -> the world snapshot for one seat (the door's own shape).
     * `opts.principal` names which body to observe (absent/'' = the local
     * seat, the human). When a principal is given the request rides the
     * door's own `?principal=` route, so a multi-agent world answers with that
     * agent's body; without one it stays on the reference DoorClient.
     */
    async observe(opts = {}) {
        const principal = opts && opts.principal;
        if (principal === undefined || principal === null || principal === '') {
            const c = await this._ensure();
            const snap = await c.observe();
            this.connected = !!(snap && snap.ok !== false);
            return snap;
        }
        const snap = await this._request('GET', '/observe?principal=' + encodeURIComponent(String(principal)));
        this.connected = !!(snap && snap.ok !== false);
        return snap;
    }

    /**
     * act(handle, verb, value, opts) -> the result of one action by stable
     * handle. `opts.principal` names which body performs it (absent/'' = the
     * local seat). A principal rides the door's own `{id,verb,value,principal}`
     * /act body, so the target body is unambiguous even when `value` is not an
     * object; without one it stays on the reference DoorClient.
     */
    async act(handle, verb, value, opts = {}) {
        if (!handle || String(handle).trim() === '') {
            return { ok: false, reason: 'act: a stable handle is required' };
        }
        const principal = opts && opts.principal;
        if (principal === undefined || principal === null || principal === '') {
            const c = await this._ensure();
            return c.act(String(handle), verb, value);
        }
        return this._request('POST', '/act', {
            id: String(handle), verb, value, principal: String(principal),
        });
    }

    /** wait_for(predicate, timeoutMs) -> resolves on the predicate or an honest timeout. */
    async waitFor(predicate, timeoutMs) {
        const c = await this._ensure();
        return c.waitFor(predicate, Number.isFinite(timeoutMs) ? timeoutMs : this.timeoutMs);
    }

    /** events(sinceFrame) -> the event ring since a frame cursor (honest cursor). */
    async events(sinceFrame) {
        const c = await this._ensure();
        return c.events(sinceFrame);
    }

    /**
     * see(opts) -> a visual capture of the surface (the eyes). Forwards to the
     * door's /see and returns the descriptor UNCHANGED; a blind door's
     * `{ ok:false, reason }` is an honest refusal, never a throw.
     */
    async see(opts = {}) {
        const c = await this._ensure();
        return c.see(opts);
    }

    /** catalog() -> the door's tools (MCP tools/list shape). */
    async catalog() {
        const c = await this._ensure();
        return c.catalog();
    }

    /**
     * nodes(opts) -> the door's world folded into the SPEC node shape via
     * gamestruct's own `doorNodes` (the SAME normalizer the catalog rides).
     *
     * gamestruct 1.6 folds the WHOLE snapshot, not just the action bar: the
     * root region, the action group and the log arrive alongside the handles
     * (a remote brain could not see health, target, party or log before).
     * A container carries no verb, so `actionable` (default true) drops it -
     * `observe()` is where a brain reads the context, `nodes()` is what it
     * can drive. Pass `{ actionable: false }` for the whole tree.
     */
    async nodes(opts = {}) {
        const { doorNodes } = await _esm();
        const snap = await this.observe();
        const all = doorNodes(snap);
        if (opts && opts.actionable === false) return all;
        return all.filter(_actionable);
    }

    /**
     * find({ role, name, actionable }) -> locate a handle without hardcoding
     * ids. The door serves `actions[]` (not a serialized `nodes` tree), so the
     * node list is folded with gamestruct's own `doorNodes` before filtering -
     * the same normalizer the catalog rides, so the two never drift.
     *
     * `actionable` (default true) keeps a container out of the result: since
     * gamestruct 1.6 the fold includes structural rows, and a brain handed
     * "Events" would act on a log it cannot drive. Ask for the whole tree
     * with `{ actionable: false }`.
     */
    async find({ role, name, actionable = true } = {}) {
        const nodes = await this.nodes({ actionable });
        const needle = name ? String(name).toLowerCase() : null;
        return nodes.find((n) =>
            (!role || n.role === role) && (!needle || String(n.name).toLowerCase().includes(needle))) || null;
    }

    // ---- the coordinator surface (the door's own multi-agent extension) ----

    /**
     * coord(op, extra) -> the door's coordinator (register/delegate/step/...).
     * This is the door's OWN extension, not one of the four primitives: it
     * POSTs `/coord { op, ... }` through the same walled transport.
     */
    async coord(op, extra = {}) {
        if (!op || String(op).trim() === '') {
            return { ok: false, reason: 'coord: an op is required' };
        }
        const body = Object.assign({ op: String(op) }, extra || {});
        return this._request('POST', '/coord', body);
    }

    /** One vant-owned request through the wall (the door's own routes). */
    async _request(method, pathname, body) {
        const headers = { 'content-type': 'application/json' };
        if (this.token) headers.authorization = 'Bearer ' + this.token;
        const res = await this._walledFetch()(this.door + pathname, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return res.json();
    }

    /** register(handle, opts) -> add an agent to the world's roster. */
    async register(handle, opts = {}) {
        return this.coord('register', { handle: String(handle), opts: opts || {} });
    }

    /** delegate(handle, task) -> queue one work item on the world roster. */
    async delegate(handle, task) {
        return this.coord('delegate', { handle: String(handle), task: task || {} });
    }

    /** step() -> advance the world roster one turn (round-robin). */
    async step() {
        return this.coord('step');
    }
}

/**
 * Connect to a gamestruct door. Returns a SynmergiaWorld (the name is the
 * first world; the contract is general).
 *
 * @param {object} config { door, token?, timeoutMs? }
 * @returns {SynmergiaWorld}
 */
function connect(config = {}) {
    return new SynmergiaWorld(config);
}

module.exports = { connect, SynmergiaWorld };
