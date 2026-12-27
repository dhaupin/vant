const errors = require('./error');
// Wave G: the shared seam. Direct require is safe — remote-transport.js
// depends only on lib/error.js; the cycle lives between connectors and
// remote (connectors → remote), not remote-transport.
const { RemoteTransport } = require('./remote-transport');
const { execSync } = require('child_process');
const _path = require('path');
const _vaf = require('./vaf');
const network = require('./network');

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

// (vant#789) A provider DEFERRAL (403 secondary limit, 429, 503) names its own
// wait: the server refused to EXECUTE the request, so nothing was created and a
// repeat is safe. One repeat inside this door, never an unbounded hold - the
// ceiling keeps a CLI request from sleeping for an hour, and a longer wait
// surfaces to the caller with its `retryAfterSeconds` intact.
const DEFERRAL_ATTEMPTS = 2;
const DEFERRAL_CEILING_MS = 65000;

/**
 * The wait a deferral named, in milliseconds, or null when the failure is not
 * a deferral (a permission 403, a 5xx, a wall refusal).
 * @returns {number|null}
 */
function _deferralWaitMs(err) {
    const details = err && err.details;
    if (!details || !details.deferral) return null;
    const seconds = Number(err.retryAfterSeconds);
    if (!Number.isFinite(seconds) || seconds < 1) return null;
    return Math.ceil(seconds) * 1000;
}

/**
 * GitProvider Base Class
 * Base class for all Git remote providers
 *
 * (pass 195 — canonization Wave G adoption, prd-canonicalization §7 wave 3)
 * GitProvider now EXTENDS RemoteTransport — the Wave F seam. The connector
 * keeps its domain surface (checkout/commit/push/pull/listBranches…) but
 * inherits the shared contract:
 *   - auth() is the ONE credential door: it resolves the provider token
 *     live (config layer first, then env through config's registry entries)
 *     instead of the old constructor snapshot. The token NEVER lands on an
 *     instance field (`this.token` is gone — redaction by construction).
 *   - verify() is honest via the base (false unless overridden); sync's
 *     verifyProvider() already treats unreachable as unverified.
 *   - classifyError/retryPolicy semantics line up with the connector's
 *     own retryable flags (both read VantError.retryable).
 * Read paths unchanged: isConfigured() now consults auth(); _requestJson,
 * _gitExec, _gitRef keep their existing behavior (the adversarial suite
 * pins those, and RemoteTransport's validators are the same template).
 */
class GitProvider extends RemoteTransport {
    // Wave G note: RemoteTransport's constructor sets name/retryPolicy/
    // counters — call it first. `config` keeps the provider's own local
    // surface (repo/url overrides); tokens NEVER go on the instance.
    constructor(config = {}) {
        super({ name: config.type || 'git' });
        this.config = config;
        this.type = config.type || 'git';
    }

    /**
     * THE ONE CREDENTIAL DOOR (Wave G). Resolves the provider token live:
     * 1. a token handed explicitly in config (tests/operator override),
     * 2. the config layer's githubToken()/registry resolution.
     * Returns null when unset (callers decide what anonymous means).
     * Overridden per connector ONLY for the connector's own env var name.
     */
    auth() {
        const cfg = this.config || {};
        if (typeof cfg.token === 'string' && cfg.token.length > 0) return cfg.token;
        try {
            const t = require('./config').githubToken();
            return typeof t === 'string' && t.length > 0 ? t : null;
        } catch (e) {
            return null;
        }
    }
    getType() {
        return this.type;
    }

    /**
     * (vant#636) WHAT THIS PROVIDER CAN GUARANTEE, AS DATA.
     *
     * A failover is a posture decision, not just a routing one: a fallback
     * that cannot run the remote-move guard (#628) silently turns rewrite
     * detection off, and sync still reports success. Declaring the
     * capabilities lets the failover REFUSE that downgrade instead of
     * discovering it in an incident.
     *
     * Derived, not hand-listed: a connector that implements `push`/`pull`
     * already has the capability, and one that inherits the base refusal does
     * not. Inheritance is the drift detector.
     */
    capabilities() {
        return Object.freeze({
            push: this.push !== GitProvider.prototype.push,
            pull: this.pull !== GitProvider.prototype.pull,
            prCreate: this.createPR !== GitProvider.prototype.createPR,
            remoteMoveGuard: _hasMoveGuard(this),
            verify: this.verify !== RemoteTransport.prototype.verify
        });
    }

    // ==================== P2 #25: PROVIDER-OP TIMEOUTS ====================
    // Every HTTP op a provider makes MUST go through _requestJson (never the
    // bare global fetch): it aborts hung sockets and throws a coded,
    // retryable NETWORK_TIMEOUT instead of hanging sync.pushAll/pullAny/rebase
    // forever. Git CLI ops MUST pass _gitOpts() to execSync so dead remotes
    // get killed instead of blocking the event loop's child.

    _gitTimeoutMs() {
        try { return require('./config').gitTimeoutMs(); } catch (e) {
            const raw = parseInt(process.env.VANT_GIT_TIMEOUT_MS || '', 10);
            if (Number.isFinite(raw) && raw > 0) return raw;
            return 60000; // git ops can legitimately stream bigger payloads
        }
    }

    _gitOpts() {
        return { timeout: this._gitTimeoutMs(), stdio: 'pipe' };
    }

    /**
     * Safe git CLI execution: argv-array only, NO shell. Every provider git
     * op goes through here so branch names / commit messages / file lists
     * (which can originate in brain-file content) can never interpolate into
     * a shell command string — the same injection class fixed in
     * bin/branch-manager.js (R-6/O-9), which previously lived on in the
     * connectors as `execSync(`git commit -m "${message}"`)`.
     * @param {string[]} args - git arguments, one string per argv element
     * @param {object} opts - forwarded to execFileSync (encoding default utf8)
     * @returns {string} stdout
     */
    _gitExec(args, opts = {}) {
        if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
            throw new errors.VantError('git exec requires an argv array of strings', { code: errors.CODES.GIT_ERROR, retryable: false });
        }
        const { execFileSync } = require('child_process');
        try {
            return execFileSync('git', args, {
                encoding: 'utf8',
                ...this._gitOpts(),
                ...opts
            });
        } catch (e) {
            const err = new errors.VantError('Git error: ' + (e.message || String(e)), { code: errors.CODES.GIT_ERROR, retryable: true });
            err.cause = e;
            throw err;
        }
    }

    /**
     * Validate a git remote/branch name for use as a single argv element.
     * Blocks option-injection (values starting with '-') and whitespace
     * smuggles; segment charset matches bin/branch-manager.js brain names.
     */
    _gitRef(name, what = 'git ref') {
        // Wave G hardening: bound the argv element. Unbounded length was the
        // one hole an env-fuzz probe found (`'x'.repeat(500)` passed) — argv
        // values have no hard OS cap but E2BIG and API path limits do, and a
        // 150-char ceiling matches RemoteTransport's ALLOWED_NAME template.
        if (typeof name !== 'string' || name.length > 150
            || !/^[a-zA-Z0-9][a-zA-Z0-9._\/-]*$/.test(name) || name.includes('..')) {
            throw new errors.VantError('Invalid ' + what + ': ' + String(name).slice(0, 40), { code: errors.CODES.VAF_PATH_BLOCKED, retryable: false });
        }
        return name;
    }

    async _requestJson(url, options = {}) {
        // (2026-12-04 transport truth) Bound what this layer will PARSE and hand
        // to a caller. The shared transport buffers the body before we see it
        // (lib/network.js has no streaming cap - reported, not owned here), so
        // this cannot prevent the read; it does stop a 200 body of arbitrary
        // size reaching JSON.parse and a connector that would then map over it.
        // Env override exists for tests and for an operator with a genuinely
        // large endpoint; the default is the largest body any provider op in
        // this repo plausibly returns.
        const maxBodyChars = (() => {
            const raw = parseInt(process.env.VANT_HTTP_MAX_BODY_CHARS || '', 10);
            if (Number.isFinite(raw) && raw > 0) return raw;
            return 32 * 1024 * 1024;
        })();
        let fallback = null;
        try { fallback = require('./config').httpTimeoutMs(); } catch (e) {}
        if (!Number.isFinite(fallback) || fallback <= 0) {
            const envRaw = parseInt(process.env.VANT_HTTP_TIMEOUT_MS || '', 10);
            fallback = Number.isFinite(envRaw) && envRaw > 0 ? envRaw : 15000;
        }
        const timeoutMs = (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
            ? options.timeoutMs
            : fallback;

        // Route through the network layer (P2 #25 follow-up): SSRF walls
        // (private-IP + DNS-rebinding), domain whitelist, shared circuit
        // breaker, events. `system: true` is the DOCUMENTED bypass for
        // system-initiated ops — defaultSandbox.canNetwork() is false by
        // default and would brick every configured sync install; provider
        // authorization happens at the entry point (explicit config, escrow,
        // recursion guard, per-provider circuits, wall-clock caps).
        // cache OFF: the network cache is not auth-keyed — a cached authed
        // response could cross tokens/repos.
        // The race timer is cleared on every exit: left armed, it held the
        // event loop open for the full timeout after each request (a CLI
        // sync lingered timeoutMs after finishing). `_fetchText` owns it now.
        try {
            const text = await this._fetchText(url, options, timeoutMs);
            // (2026-12-04 transport truth) A 2xx used to be handed to the caller
            // whatever it was: JSON.parse(text) or the raw TEXT on any failure,
            // so an HTML error page or a truncated body reached a connector that
            // reads data.owner.login and answered undefined, or crashed reading
            // a property of a string (measured: typeof === 'string'). One
            // contract now: a parsed value, or a named refusal. Nothing in this
            // repo wants the text - every one of the four call sites reads
            // object fields - so a caller that needs raw bytes must not use
            // this method.
            const body = typeof text === 'string' ? text : String(text);
            if (body.length > maxBodyChars) {
                throw new errors.VantError(`Provider API response too large: ${body.length} chars (cap ${maxBodyChars})`, {
                    code: 'NETWORK_BODY_TOO_LARGE',
                    retryable: false,
                    details: { url, bytes: body.length, maxBodyChars }
                });
            }
            // A 204 / empty 200 is a legitimate "no body": answer null rather
            // than the empty STRING, which read as a value to every truthiness
            // check ("" && ... was false, so callers silently lost the fact).
            if (body.trim() === '') return null;
            try {
                return JSON.parse(body);
            } catch (parseErr) {
                // Deliberately no body snippet: a provider error page can echo a
                // token, and this error is logged and audited. Length + the fact
                // is enough to diagnose, and err.details.cause keeps the reason.
                const err = new errors.VantError(
                    `Provider API returned a body that is not JSON (${body.length} chars from ${url})`,
                    {
                        code: 'NETWORK_BAD_JSON',
                        retryable: false,
                        details: { url, bytes: body.length }
                    });
                err.cause = parseErr;
                throw err;
            }
        } catch (e) {
            if (e instanceof errors.VantError) throw e;
            const msg = String((e && e.message) || e);
            // (2026-12-04 transport truth) The status used to be recovered with
            // an UNANCHORED /HTTP (\d{3})/ over the whole message, so ANY failure
            // whose text mentioned one was reported as a provider HTTP error -
            // including a wall refusal whose URL ended in "HTTP 500", measured as
            // NETWORK_HTTP_ERROR retryable:true when the truth was a permanently
            // blocked request. The transport rejects with exactly `HTTP <n>` and
            // carries no typed status, so: prefer a typed status when the error
            // has one, otherwise anchor the message. The wall is checked first,
            // because a blocked request must never be retried as a 5xx.
            if (/not allowed|blocked|internal IP|DNS rebinding|capability not allowed/i.test(msg)) {
                throw new errors.VantError(`Provider API request blocked: ${msg}`, {
                    code: 'NETWORK_BLOCKED',
                    retryable: false,
                    details: { url }
                });
            }
            const typedStatus = Number(e && (e.status || e.statusCode));
            // Anchored at the START of the message (the transport's own shape is
            // `HTTP <n>`; older call sites append ` for <url>`), never a substring
            // search: a blocked URL that happens to end in "HTTP 500" is not a 500.
            const statusMatch = /^HTTP (\d{3})\b/.exec(msg.trim());
            const status = Number.isInteger(typedStatus) && typedStatus >= 100 && typedStatus <= 599
                ? typedStatus
                : (statusMatch ? parseInt(statusMatch[1], 10) : null);
            if (status !== null) {
                const err = new errors.VantError(`Provider API error: HTTP ${status}` + (msg.trim() === `HTTP ${status}` ? '' : ` (${msg.trim().slice(0, 160)})`), {
                    code: 'NETWORK_HTTP_ERROR',
                    // 408 (request timeout) and 425 (too early) are as retryable
                    // as 429; nothing else in the 4xx class is.
                    retryable: status >= 500 || status === 429 || status === 408 || status === 425,
                    details: { url, status }
                });
                // The typed fact, not just a string a caller has to regex: a
                // caller that writes e.message.includes('404') treats ANY failure
                // whose text contains 404 (a URL path, a blocked host) as "the
                // file does not exist". e.status is the answer that cannot lie.
                err.status = status;
                throw err;
            }
            throw e;
        }
    }

    /**
     * One transport attempt, bounded by a real wall-clock deadline.
     */
    async _fetchOnce(url, options, timeoutMs) {
        let raceTimer = null;
        try {
            return await Promise.race([
                network.fetch(url, {
                    method: options.method || 'GET',
                    // GitHub answers 403 before reading a token when the request
                    // has no User-Agent, and the shared network layer sends none.
                    // The transport owns the default so every provider inherits
                    // it; an explicit caller header still wins.
                    headers: { 'User-Agent': 'vant-os', ...(options.headers || {}) },
                    body: options.body,
                    cache: false,
                    system: true,
                    timeout: timeoutMs
                }),
                new Promise((_, reject) => { raceTimer = setTimeout(() => reject(
                    new errors.VantError(`Provider API request timed out after ${timeoutMs}ms`, {
                        code: errors.CODES.NETWORK_TIMEOUT,
                        retryable: true,
                        details: { url, timeoutMs }
                    })), timeoutMs); })
            ]);
        } finally {
            if (raceTimer) clearTimeout(raceTimer);
        }
    }

    /**
     * (vant#789) Repeat a DEFERRAL once, on the server's own clock.
     *
     * A deferral means the server refused to execute the request, so a repeat
     * cannot duplicate a comment or a merge; a 5xx is deliberately NOT retried
     * here because that write may have landed. A wait past the ceiling is not
     * slept through: the error propagates carrying `retryAfterSeconds`, so the
     * caller reports "wait N seconds" instead of burning an attempt early.
     */
    async _fetchText(url, options, timeoutMs) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this._fetchOnce(url, options, timeoutMs);
            } catch (e) {
                const waitMs = _deferralWaitMs(e);
                if (waitMs === null || attempt >= DEFERRAL_ATTEMPTS || waitMs > DEFERRAL_CEILING_MS) throw e;
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }
    }

    // ==================== REMOTE MOVE GUARD (vant#628) ====================
    // Sync must distinguish "the remote advanced" from "the remote was
    // rewritten". These three reads are the evidence: the remote tip, a fetch
    // that makes the tip's objects local, and the ancestor test between two
    // commits. All three are GIT reads (every connector extends this class and
    // drives the git CLI), argv-only like every other op here.

    /** The remote tip of `branch` (40 hex), or null when the branch is absent. */
    async remoteHead(branch) {
        const branchName = this._gitRef(branch, 'branch name');
        let out;
        try {
            out = this._gitExec(['ls-remote', 'origin', 'refs/heads/' + branchName]);
        } catch (e) {
            return null;   // an unreachable remote is the pull's error to report, not this read's
        }
        const sha = String(out || '').trim().split('\n')[0].split(/\s+/)[0] || '';
        return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    }

    /** Fetch one branch so its commits exist locally (needed by isAncestor). */
    async fetchBranch(branch) {
        const branchName = this._gitRef(branch, 'branch name');
        this._gitExec(['fetch', 'origin', branchName]);
        return branchName;
    }

    /** The local HEAD commit, or null outside a checkout. */
    async headSha() {
        try {
            const out = this._gitExec(['rev-parse', 'HEAD']);
            const sha = String(out || '').trim();
            return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
        } catch (e) {
            return null;
        }
    }

    /**
     * Is `ancestor` reachable from `descendant`? Both must be 40-hex commits
     * already present locally (fetchBranch first). Exit 1 is a real "no";
     * anything else is a git failure and stays typed.
     */
    async isAncestor(ancestor, descendant) {
        const a = String(ancestor || '');
        const d = String(descendant || '');
        if (!/^[0-9a-f]{40}$/.test(a) || !/^[0-9a-f]{40}$/.test(d)) return false;
        const { execFileSync } = require('child_process');
        try {
            execFileSync('git', ['merge-base', '--is-ancestor', a, d], this._gitOpts());
            return true;
        } catch (e) {
            if (e && e.status === 1) return false;
            throw new errors.VantError('Git error: ' + ((e && e.message) || String(e)), { code: errors.CODES.GIT_ERROR, retryable: true });
        }
    }

    async checkout(branchName, _create = true) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async commit(message, _options = {}) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async push(_branch = null) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async pull(_branch = null) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async listBranches() {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async currentBranch() {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async createPR(_options) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    /** Delete a remote branch by name. Providers with an API override this. */
    async deleteBranch(branch) {
        this._gitRef(branch, 'branch name');
        throw new errors.VantError(
            'Provider ' + (this.type || 'unknown') + ' does not support remote branch deletion',
            { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async getPRStatus(_prId) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    async getRepoInfo() {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }

    isConfigured() {
        return false;
    }

    async updateAvatar(_imagePath) {
        throw new errors.VantError('Not implemented', { code: errors.CODES.NOT_IMPLEMENTED, retryable: false });
    }
}

// Export early to avoid circular dependency with connectors
module.exports = { GitProvider };

// ==================== LAZY CONNECTOR RESOLUTION ====================
// Every connector declares `class X extends require('../remote').GitProvider`
// at LOAD time, so the cycle runs connector -> remote -> connector. Loading a
// connector FIRST left this module destructuring a half-built module (the
// connector was still evaluating, its exports empty), and every provider class
// here stayed `undefined` forever -- `new GitHubProvider()` then threw
// "GitHubProvider is not a constructor" from getAllProviders()/getProvider().
// Resolve each class on first USE instead: by then all five connectors have
// finished evaluating, whatever the require order was.
const _connectorFiles = {
    GitHubProvider: 'github',
    GitLabProvider: 'gitlab',
    BitbucketProvider: 'bitbucket',
    SelfHostedProvider: 'selfhosted',
    GiteaProvider: 'gitea'
};
const _connectorClasses = {};

function _providerClass(name) {
    if (_connectorClasses[name]) return _connectorClasses[name];
    const file = _connectorFiles[name];
    const mod = require(`./connectors/${file}`);
    const cls = mod && mod[name];
    if (typeof cls !== 'function') {
        throw new errors.VantError(`Connector ${file} did not export ${name}`, {
            code: errors.CODES.NOT_IMPLEMENTED,
            retryable: false
        });
    }
    _connectorClasses[name] = cls;
    return cls;
}

// Same names on module.exports, now as memoising getters so a caller that
// reads `remote.GitHubProvider` keeps working without this module requiring
// the connector during its own evaluation.
for (const _name of Object.keys(_connectorFiles)) {
    Object.defineProperty(module.exports, _name, {
        enumerable: true,
        configurable: true,
        get() {
            const cls = _providerClass(_name);
            Object.defineProperty(module.exports, _name, {
                enumerable: true,
                configurable: true,
                writable: true,
                value: cls
            });
            return cls;
        }
    });
}

function detectProvider() {
    try {
        const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8' }).trim();
        if (remoteUrl.includes('github.com') || remoteUrl.includes('github')) {
            return 'github';
        } else if (remoteUrl.includes('gitlab.com') || remoteUrl.includes('gitlab')) {
            return 'gitlab';
        } else if (remoteUrl.includes('bitbucket.org') || remoteUrl.includes('bitbucket')) {
            return 'bitbucket';
        } else {
            return 'selfhosted';
        }
    } catch (e) {
        return 'selfhosted';
    }
}

function getProvider(type = null, config = {}) {
    const providerType = type || detectProvider();
    switch (providerType) {
        case 'github':
            return new (_providerClass('GitHubProvider'))(config);
        case 'gitlab':
            return new (_providerClass('GitLabProvider'))(config);
        case 'bitbucket':
            return new (_providerClass('BitbucketProvider'))(config);
        case 'gitea':
            return new (_providerClass('GiteaProvider'))(config);
        case 'selfhosted':
        default:
            return new (_providerClass('SelfHostedProvider'))(config);
    }
}

function getAllProviders(config = {}) {
    return {
        github: new (_providerClass('GitHubProvider'))(config),
        gitlab: new (_providerClass('GitLabProvider'))(config),
        bitbucket: new (_providerClass('BitbucketProvider'))(config),
        gitea: new (_providerClass('GiteaProvider'))(config),
        selfhosted: new (_providerClass('SelfHostedProvider'))(config)
    };
}

// ==================== FAILOVER POSTURE (vant#636) ====================
//
// `sync.pullAny()` walks providers until one works. The remote-move guard
// (#628) is deliberately ADDITIVE: a provider without the git reads answers
// `unsupported` and the pull proceeds. Measured pre-fix: with a guard-capable
// primary failing, a guard-less fallback served the pull and sync answered
// `success: true`, verdict `unsupported` - the rewrite protection was gone and
// no surface said so.
//
// The rule here: a FALLBACK may not drop a safety capability the PRIMARY
// declared. The primary's own posture is the baseline; a single provider is
// never refused for being what it is (nothing was downgraded).

const SAFETY_CAPABILITIES = Object.freeze(['remoteMoveGuard']);

function _hasMoveGuard(provider) {
    return !!provider
        && typeof provider.fetchBranch === 'function'
        && typeof provider.remoteHead === 'function'
        && typeof provider.isAncestor === 'function'
        && typeof provider.headSha === 'function';
}

function _providerName(provider) {
    try {
        if (provider && typeof provider.getType === 'function') return String(provider.getType());
    } catch (e) { /* fall through to name/unknown */ }
    return (provider && typeof provider.name === 'string') ? provider.name : 'unknown';
}

/**
 * Read a provider's declared capabilities. A provider that declares its own
 * `capabilities()` is trusted; anything else is probed by method shape, so a
 * test double or a future connector cannot claim a capability it lacks.
 */
function capabilitiesOf(provider) {
    if (provider && typeof provider.capabilities === 'function') {
        try {
            const declared = provider.capabilities();
            if (declared && typeof declared === 'object') return declared;
        } catch (e) { /* a broken declaration is a failed probe: use the method shape */ }
    }
    return {
        push: !!provider && typeof provider.push === 'function',
        pull: !!provider && typeof provider.pull === 'function',
        prCreate: !!provider && typeof provider.createPR === 'function',
        remoteMoveGuard: _hasMoveGuard(provider),
        verify: !!provider && typeof provider.verify === 'function'
    };
}

/** The safety capabilities the PRIMARY actually holds: the failover baseline. */
function safetyBaseline(primary) {
    const caps = capabilitiesOf(primary);
    return SAFETY_CAPABILITIES.filter((name) => caps[name] === true);
}

/**
 * Would using `fallback` after `primary` downgrade the posture?
 * @returns {null|{ok:false, code:string, provider:string, required:string[],
 *                  missing:string[], message:string}}
 */
function failoverRefusal(primary, fallback, opts = {}) {
    const required = Array.isArray(opts.require) ? opts.require : safetyBaseline(primary);
    if (!required.length) return null;
    const caps = capabilitiesOf(fallback);
    const missing = required.filter((name) => caps[name] !== true);
    if (!missing.length) return null;
    const name = _providerName(fallback);
    return {
        ok: false,
        code: errors.CODES.PROVIDER_CAPABILITY_MISSING,
        provider: name,
        required,
        missing,
        message: 'sync fallback ' + name + ' is refused: it lacks ' + missing.join(', ')
            + ' but the primary held ' + required.join(', ')
            + ' - a failover may not downgrade the posture'
    };
}

/**
 * Pick the first eligible provider, refusing any fallback weaker than the
 * primary. Used by callers that want one answer; `pullAny` keeps its own loop
 * so a served provider that FAILS can still hand over to the next eligible one.
 */
function selectFailover(candidates, opts = {}) {
    const list = Array.isArray(candidates) ? candidates : [];
    if (!list.length) {
        return {
            ok: false, code: errors.CODES.PROVIDER_CAPABILITY_MISSING,
            provider: null, servedBy: null, fallback: false, refused: [],
            message: 'no failover candidate'
        };
    }
    const primary = opts.primary || list[0];
    const refused = [];
    for (const provider of list) {
        if (provider === primary) {
            return { ok: true, code: null, provider, servedBy: _providerName(provider), fallback: false, refused };
        }
        const refusal = failoverRefusal(primary, provider, opts);
        if (refusal) { refused.push(refusal); continue; }
        return { ok: true, code: null, provider, servedBy: _providerName(provider), fallback: true, refused };
    }
    return {
        ok: false, code: errors.CODES.PROVIDER_CAPABILITY_MISSING,
        provider: null, servedBy: null, fallback: false, refused,
        message: 'no eligible failover: ' + (refused.map((r) => r.provider + ' lacks ' + r.missing.join(',')).join('; ') || 'no candidate')
    };
}

// Extend exports instead of overwriting to preserve early GitProvider export for connectors
Object.assign(module.exports, {
    getProvider,
    detectProvider,
    getAllProviders,
    GitProvider,

    // (vant#636) failover posture
    SAFETY_CAPABILITIES,
    capabilitiesOf,
    safetyBaseline,
    failoverRefusal,
    selectFailover,
    // Provider classes are lazy getters defined above (GitHub/GitLab/
    // Bitbucket/SelfHosted/Gitea) -- not assigned here, because touching one
    // mid-cycle would require a connector that is still evaluating.

    // Multibrain
    getBrainRemoteConfig,
    setBrainRemoteConfig,

    // Multibrain Stack
    getStackRemoteConfigs
});

// ==================== MULTIBRAIN SUPPORT ====================

const _brainRemoteConfigs = {};

function getBrainRemoteConfig() {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    return _brainRemoteConfigs[brainName] || { provider: 'github' };
}

function setBrainRemoteConfig(config) {
    const brain = require('./brain');
    const brainName = brain.getCurrentBrain();
    _brainRemoteConfigs[brainName] = config;
    return true;
}

// ==================== MULTIBRAIN STACK SUPPORT ====================

function getStackRemoteConfigs() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = { source: 'stack', brains: stack, byBrain: {} };

    for (const brainName of stack) {
        try {
            results.byBrain[brainName] = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getBrainRemoteConfig())
                : getBrainRemoteConfig();
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }
    return results;
}
