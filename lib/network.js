/**
 * Vant Network Layer (v0.8.6)
 * Handles network connectivity, retries, timeouts, and latency
 * WITH EVENT EMISSIONS - connection lifecycle emits globally
 *
 * Features:
 * - Online/offline detection
 * - Latency measurement
 * - Retry with exponential backoff
 * - Request timeouts
 * - Circuit breaker (via QoS)
 * - HTTP connection pooling
 * - Response caching
 */

const _crypto = require('crypto');
const https = require('https');
const http = require('http');
const dns = require('dns');
const fs = require('fs');
// 0.8.6 T13b: network owns its own Cache instance. The
// defaultCache singleton is gone; consumers must instantiate.
const { Cache } = require('./cache');
const cache = new Cache();
const config = require('./config');
const errors = require('./error');
const { assertHeaders } = require('./header-value');
const clock = require('./clock');

// Durations (latency, uptime, freshness deadlines) use the monotonic clock;
// wall time stays for display stamps and absolute HTTP-date headers.
function _now() {
    return clock.nowMono();
}

// Lazy load CircuitBreaker to avoid circular dependency
let _circuitBreaker = null;
function _getCircuitBreaker() {
    if (!_circuitBreaker) {
        const { CircuitBreaker } = require('./qos');
        _circuitBreaker = CircuitBreaker;
    }
    return _circuitBreaker;
}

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

// Lazy load sandbox for capability check
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) {
        try { _sandbox = require('./sandbox'); } catch (e) {}
    }
    return _sandbox;
}

// ==================== CONFIG ====================
// (T1205-VANT-Z1KKV) Config-backed fields resolve lazily on first read so
// importing this module as a standalone library does not call config.get()
// while the untouched sandbox is still default-deny. A refused config read
// keeps the built-in default; explicit writes via setAllowedDomains or tests
// override the cached value.
const CONFIG = {
    DEFAULT_TIMEOUT_MS: 30000,
    DEFAULT_RETRIES: 3,
    DEFAULT_BACKOFF_MS: 1000,
    MAX_BACKOFF_MS: 30000,
    LATENCY_SAMPLE_SIZE: 3,
    ONLINE_CHECK_URL: 'https://www.google.com',
    ONLINE_CHECK_TIMEOUT: 5000,
    MAX_REDIRECTS: 10
};
const _NETWORK_CONFIG_DEFAULTS = {
    // (2026-12-04 transport truth) A response body used to accumulate with no
    // bound at all: one streaming endpoint could hold the process's heap. 32 MiB
    // is the same ceiling the provider transport landed on, and `maxBodyChars`
    // per call can lower (never raise past nothing) it.
    MAX_BODY_CHARS: 32 * 1024 * 1024,
    POOL_SIZE: 5,
    CACHE_TTL: 60000,
    CIRCUIT_THRESHOLD: 3,
    CIRCUIT_TIMEOUT: 30000,
    allowedDomains: [],
    blockExternal: false
};
const _networkConfigValues = Object.create(null);
const _networkConfigOverrides = Object.create(null);
let _networkConfigLoaded = false;
function _loadNetworkConfig() {
    if (_networkConfigLoaded) return;
    _networkConfigLoaded = true;
    const read = (key, fallback) => {
        try {
            const value = config.get(key);
            return value === undefined || value === null ? fallback : value;
        } catch (e) {
            return fallback;
        }
    };
    _networkConfigValues.MAX_BODY_CHARS = read('network.maxBodyChars', null) || _NETWORK_CONFIG_DEFAULTS.MAX_BODY_CHARS;
    _networkConfigValues.POOL_SIZE = read('network.poolSize', null) || _NETWORK_CONFIG_DEFAULTS.POOL_SIZE;
    _networkConfigValues.CACHE_TTL = read('network.cacheTTL', null) ?? _NETWORK_CONFIG_DEFAULTS.CACHE_TTL;
    _networkConfigValues.CIRCUIT_THRESHOLD = read('network.circuitThreshold', null) || _NETWORK_CONFIG_DEFAULTS.CIRCUIT_THRESHOLD;
    _networkConfigValues.CIRCUIT_TIMEOUT = read('network.circuitTimeout', null) ?? _NETWORK_CONFIG_DEFAULTS.CIRCUIT_TIMEOUT;
    const domains = read('network.allowedDomains', null);
    _networkConfigValues.allowedDomains = Array.isArray(domains) ? domains : _NETWORK_CONFIG_DEFAULTS.allowedDomains;
    _networkConfigValues.blockExternal = read('network.blockExternal', null) === true;
    _networkConfigValues.cacheEnabled = read('network.cache', null) !== false;
}
for (const key of Object.keys(_NETWORK_CONFIG_DEFAULTS)) {
    Object.defineProperty(CONFIG, key, {
        enumerable: true,
        configurable: true,
        get() {
            _loadNetworkConfig();
            return Object.prototype.hasOwnProperty.call(_networkConfigOverrides, key)
                ? _networkConfigOverrides[key] : _networkConfigValues[key];
        },
        set(value) {
            _networkConfigOverrides[key] = value;
        }
    });
}

// ==================== DOMAIN WHITELIST ====================

// Block internal/private IPs (SSRF protection)
const INTERNAL_IP_PATTERNS = [
    /^127\.\d+\.\d+\.\d+$/,                        // 127.0.0.0/8 (localhost)
    /^169\.254\.\d+\.\d+$/,                       // 169.254.0.0/16 (link-local, AWS metadata)
    // (round-20) 169.254 was not the whole metadata class: Alibaba Cloud ECS
    // answers on 100.100.100.200 and Oracle Cloud Classic on 192.0.0.192, and
    // both sailed the wall (measured: isInternalIP false, socket dialled).
    // These are the EXACT hosts, not 100.64.0.0/10 — that range is Tailscale's
    // device network, and the documented LAN-relay posture needs it reachable
    // when an operator allowlists it. The v4-mapped forms are covered by
    // `_embeddedIPv4` below.
    /^100\.100\.100\.200$/,                        // Alibaba Cloud ECS metadata
    /^192\.0\.0\.192$/,                            // Oracle Cloud Classic metadata
    /^10\.\d+\.\d+\.\d+$/,                       // 10.0.0.0/8
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,       // 172.16.0.0/12
    /^192\.168\.\d+\.\d+$/,                     // 192.168.0.0/16
    /^0\.\d+\.\d+\.\d+$/,                        // 0.0.0.0/8
    /^224\.\d+\.\d+\.\d+$/,                      // 224.0.0.0/4 (multicast)
    /^::1$/,                                    // IPv6 localhost
    /^::$/,                                     // IPv6 any
    /^[0:]+:[0:]+$/,                            // IPv6 collapsed
    // (round-2 audit) match the FULL CIDR, not just the literal base prefix:
    // `fe80:` missed fe81-febf and `fc00:`/`fd00:` missed fc01-fdff, so most
    // of fc00::/7 and fe80::/10 sailed the wall; v6 multicast (ff00::/8) had
    // no pattern at all. The deprecated site-local fec0::/10 (RFC 3879) is
    // not public-routable either, so it gets the same full-range refusal.
    /^fe[89ab][0-9a-f]:/i,                      // fe80::/10 (link-local)
    /^fe[c-f][0-9a-f]:/i,                       // fec0::/10 (deprecated site-local)
    /^f[cd][0-9a-f]{2}:/i,                      // fc00::/7 (unique local)
    /^ff[0-9a-f]{2}:/i                          // ff00::/8 (multicast)
];

/**
 * Decode the IPv4 address an IPv6 literal embeds, or null when it embeds none.
 * Only the prefixes that actually carry an IPv4 endpoint count: v4-mapped
 * (`::ffff:0:0/96`), v4-compatible (`::/96`), v4-translated
 * (`::ffff:0:0:0/96`) and NAT64 (`64:ff9b::/96`), written compressed or full,
 * with a hex or dotted tail. The last 32 bits of any OTHER IPv6 literal are
 * not an IPv4 address: treating them as one refused public answers such as
 * httpbin.org's `2600:1f18:2da1:d400:5c03:f07e:e0be:7edd` as
 * `224.190.126.221` multicast. Same parser shape as
 * `web/kit/contracts/relay-contract.js` embeddedIpv4().
 */
function _embeddedIPv4(host) {
    const low = String(host).toLowerCase().replace(/^\[|\]$/g, '');
    if (!low.includes(':')) return null;
    let text = low;
    const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
    if (dotted) {
        const o = dotted.slice(2).map((x) => parseInt(x, 10));
        if (o.some((x) => x > 255)) return null;
        text = dotted[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
    }
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
    const groups = head.concat(new Array(halves.length === 2 ? fill : 0).fill('0'), tail);
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    const n = groups.map((g) => parseInt(g, 16));
    const zeroHead = n[0] === 0 && n[1] === 0 && n[2] === 0 && n[3] === 0 && n[4] === 0;
    const mapped = zeroHead && n[5] === 0xffff;
    const compatible = zeroHead && n[5] === 0;
    const translated = n[0] === 0 && n[1] === 0 && n[2] === 0 && n[3] === 0 && n[4] === 0xffff && n[5] === 0;
    const nat64 = n[0] === 0x64 && n[1] === 0xff9b && n[2] === 0 && n[3] === 0 && n[4] === 0 && n[5] === 0;
    if (!mapped && !compatible && !translated && !nat64) return null;
    return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join('.');
}

function isInternalIP(hostname) {
    // Strip IPv6 brackets if present: [::1] -> ::1
    const cleaned = String(hostname).replace(/^\[|\]$/g, '');
    // (round-2 audit) An IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96)
    // or NAT64 (64:ff9b::/96) literal reaches the SAME v4 endpoint as its
    // dotted form. `127.0.0.1` was refused while `[::ffff:127.0.0.1]` (and
    // `[::ffff:7f00:1]`) sailed through to loopback — a full SSRF-wall
    // bypass. Check the embedded v4 alongside the literal.
    const embedded = _embeddedIPv4(cleaned);
    const candidates = embedded ? [cleaned, embedded] : [cleaned];
    return candidates.some(c => INTERNAL_IP_PATTERNS.some(pattern => pattern.test(c)));
}

// (pass 270) THE LAN SCOPE — the private-LAN carve-out for intranet relays.
// Loopback + RFC1918 + IPv6 ULA/::1 are the ADDRESSES of a real pod-on-a-
// LAN mesh. Cloud metadata (169.254), multicast, 0.0.0.0 and IPv6
// link-local are refused in EVERY mode — no posture ever admits them.
const PRIVATE_LAN_PATTERNS = [
    /^127\.\d+\.\d+\.\d+$/,                        // 127.0.0.0/8
    /^10\.\d+\.\d+\.\d+$/,                       // 10.0.0.0/8
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,       // 172.16.0.0/12
    /^192\.168\.\d+\.\d+$/,                     // 192.168.0.0/16
    /^::1$/,                                    // IPv6 localhost
    // (round-2 audit) the real fc00::/7 range, not the literal `fc0:`/`fd0:`
    // the old `fc[0-9a-f]:` matched (which both admitted the non-ULA fc0: and
    // missed every fc01-fdff address).
    /^f[cd][0-9a-f]{2}:/i                       // IPv6 unique local fc00::/7
];
const NON_LAN_INTERNAL_PATTERNS = [
    /^169\.254\.\d+\.\d+$/,                       // link-local (cloud metadata!)
    /^100\.100\.100\.200$/,                        // Alibaba Cloud ECS metadata
    /^192\.0\.0\.192$/,                            // Oracle Cloud Classic metadata
    /^0\.\d+\.\d+\.\d+$/,                        // 0.0.0.0/8
    /^224\./,                                   // multicast
    /^ff[0-9a-f]{2}:/i,                         // IPv6 multicast ff00::/8
    /^fe[89ab][0-9a-f]:/i,                      // IPv6 link-local fe80::/10
    /^fe[c-f][0-9a-f]:/i                        // IPv6 site-local fec0::/10
];

/** True when the hostname is inside a private-LAN scope (and not one of the
 *  always-hostile internal ranges). The intranet relay posture admits
 *  EXACTLY these as plain-http hop origins. */
function isPrivateLanIP(hostname) {
    const cleaned = String(hostname).replace(/^\[|\]$/g, '');
    // Grade the literal first: `::1` IS loopback, while `::` is not LAN. Both
    // decode through `::/96` to 0.0.0.0/0.0.0.1, and the 0.0.0.0/8 non-LAN
    // pattern must not erase ::1's LAN membership.
    if (PRIVATE_LAN_PATTERNS.some(pattern => pattern.test(cleaned))
        && !NON_LAN_INTERNAL_PATTERNS.some(pattern => pattern.test(cleaned))) {
        return true;
    }
    // (round-2 audit) mirror isInternalIP: a v4-mapped literal is the LAN
    // address it embeds, not a hostile binding probe.
    const embedded = _embeddedIPv4(cleaned);
    return embedded !== null
        && PRIVATE_LAN_PATTERNS.some(pattern => pattern.test(embedded))
        && !NON_LAN_INTERNAL_PATTERNS.some(pattern => pattern.test(embedded));
}

// DNS rebinding protection: resolve hostname and verify IP before request
// (pass 270) policy: 'refuse' (default — the standing SSRF wall) or
// 'privateLan' (a private-LAN hostname resolving to LAN IPs is LEGIT — the
// pod IS on the LAN; link-local/multicast answers still refuse).
async function resolveAndCheckIP(hostname, policy) {
    // (round-2 audit) resolve4 alone let a v6-only internal target through:
    // a hostname whose A record is absent/public but whose AAAA is ::1 or a
    // ULA slipped the wall (and Node then dialled the v6 address). Resolve
    // BOTH families and refuse if ANY answer is internal. DNS failure on a
    // family is not an error — the other family still decides.
    const lookup = (fn) => new Promise((resolve) => fn(hostname, (err, addrs) => resolve(err || !addrs ? [] : addrs)));
    const [v4, v6] = await Promise.all([
        lookup(dns.resolve4.bind(dns)),
        lookup(dns.resolve6.bind(dns))
    ]);
    const addresses = [...v4, ...v6];
    if (addresses.length === 0) return null; // DNS failure is not a security issue
    for (const ip of addresses) {
        if (_ipRefused(ip, policy)) return { blocked: true, ip };
    }
    return { blocked: false, addresses };
}

function _ipRefused(ip, policy) {
    return (policy === 'privateLan')
        ? (isInternalIP(ip) && !isPrivateLanIP(ip))
        : isInternalIP(ip);
}

// The resolveAndCheckIP pre-check asks the DNS SERVERS (dns.resolve*), but
// the socket dials whatever getaddrinfo (dns.lookup) answers: /etc/hosts
// names such as `localhost`, mDNS names, or a record that re-binds between
// the two lookups reached internal addresses with the wall green. Vet the
// address the connection actually uses, in the request's own lookup.
function _guardedLookup(policy) {
    return (hostname, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        dns.lookup(hostname, opts, (err, address, family) => {
            if (err) return cb(err, address, family);
            const list = Array.isArray(address) ? address.map(a => a.address) : [address];
            const bad = list.find(ip => _ipRefused(ip, policy));
            if (bad) {
                _emit('network:blocked', { host: hostname, reason: 'dns-rebinding', timestamp: Date.now() });
                return cb(_refusal(`Network: DNS rebinding blocked - resolved to internal IP ${bad}`,
                    'NETWORK_BLOCKED', { reason: 'dns-rebinding', details: { host: hostname, ip: bad } }));
            }
            cb(null, address, family);
        });
    };
}

// (2026-12-04 transport truth) Every refusal in this module used to be a bare
// Error, so a caller could not branch on WHY a fetch failed without regexing the
// message (the provider transport upstream was doing exactly that: an unanchored
// /HTTP (\d{3})/ over the text). One shape, named reasons, message text unchanged.
function _refusal(message, code, extra = {}) {
    const err = new errors.VantError(message, {
        code,
        retryable: extra.retryable === true,
        statusCode: extra.statusCode,
        details: { ...(extra.details || {}) }
    });
    // `reason` names WHICH wall, because every wall shares one code: the rest of
    // the tree already calls a wall refusal NETWORK_BLOCKED (lib/remote.js
    // re-emits exactly that), so the source speaks the same word and the finer
    // fact rides beside it instead of forking the vocabulary.
    if (extra.reason) err.reason = extra.reason;
    return err;
}

function isWhitelistedHost(hostname) {
    return CONFIG.allowedDomains.some(d =>
        hostname === d || hostname.endsWith('.' + d)
    );
}

function isDomainAllowed(url, policy) {
    try {
        const hostname = new URL(url).hostname;

        // SSRF: Block internal IPs unless explicitly whitelisted
        // (pass 270) privateLan policy: a real private-LAN hostname is a
        // first-class address (the mesh ON the lan), never a binding probe.
        if (isInternalIP(hostname) && !CONFIG.allowedDomains.includes(hostname)) {
            if (policy === 'privateLan' && isPrivateLanIP(hostname)) {
                // fall through to the whitelist/external rules below
            } else {
                return false;
            }
        }

        // Allow all if no blockExternal and no whitelist
        if (!CONFIG.blockExternal && !CONFIG.allowedDomains.length) {
            return true;
        }

        // Check whitelist
        return isWhitelistedHost(hostname);
    } catch(e) {
        return false;
    }
}

function setAllowedDomains(domains) {
    CONFIG.allowedDomains = domains;
}

function getAllowedDomains() {
    return [...CONFIG.allowedDomains];
}

// ==================== TLS POSTURE (vant#663) ====================
// VERIFICATION IS ON, AND THERE IS NO SWITCH TO TURN IT OFF.
//
// Measured on the tree before this landed: nothing under `lib/` or `bin/` set
// `rejectUnauthorized: false`, read `NODE_TLS_REJECT_UNAUTHORIZED`, or read a
// `strictSSL` flag - zero hits across js, md, yml and ini. The premise of
// "some code paths may disable it" was false, so the work is the three things
// that were missing: a path that serves the operator's REAL need (a peer signed
// by a private CA), a written policy, and a gate that catches the next
// `rejectUnauthorized: false` before it lands.
//
// VANT_CA_BUNDLE ADDS anchors. It cannot subtract them: Node unions an explicit
// `ca` into the default trust store for the connection, so a bundle this install
// cannot use must REFUSE rather than fall back - a silent fallback is a wider
// trust surface wearing the name of a narrower one.

const _TLS_VERIFY_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
    'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_SIGNATURE_FAILURE',
    'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_CHAIN_TOO_LONG',
    'PATH_LENGTH_EXCEEDED', 'ERR_TLS_CERT_ALTNAME_INVALID'
]);

/**
 * A VERIFICATION FAILURE IS A REFUSAL, NOT A TRANSPORT FAULT.
 *
 * The request error handler handed the raw Node error to the caller, so a peer
 * with an untrusted certificate surfaced as `DEPTH_ZERO_SELF_SIGNED_CERT` with
 * no `code` this tree owns - indistinguishable from a reset socket to anything
 * that branches on the code, and impossible to gate on. It is named here, with
 * the remedy (the bundle) in the message and never the peer's certificate text.
 */
function _asTlsRefusal(err) {
    if (!err || !_TLS_VERIFY_CODES.has(String(err.code || ''))) return null;
    return _refusal(
        'Network: TLS verification failed (' + err.code + '): this install does not trust the peer certificate'
        + ' - if the peer is signed by a private CA, set VANT_CA_BUNDLE to that CA bundle',
        'NETWORK_TLS_REFUSED', { reason: 'verify', details: { verifyCode: err.code } });
}

function _caBundlePath() {
    const raw = process.env.VANT_CA_BUNDLE;
    return raw && String(raw).trim() ? String(raw).trim() : '';
}

/**
 * Read and grade a CA bundle BEFORE Node sees it.
 *
 * Node takes any string as `ca` and does not complain at agent construction: a
 * truncated paste, a DER file or a private key pasted by mistake only fails at
 * the handshake, where the code (`ERR_SSL_...`) blames the peer. Grading the
 * file here keeps the blame line right and names the file.
 *
 * @returns {{pem:string,count:number,key:string}|{error:string,key:string}}
 */
function _readCaBundle(file) {
    let st;
    try {
        st = fs.statSync(file);
    } catch (e) {
        const why = e.code === 'ENOENT' ? 'file not found'
            : e.code === 'EACCES' ? 'file not readable (permissions)'
            : 'cannot be read (' + (e.code || 'unknown error') + ')';
        return { error: why, key: file + '|missing' };
    }
    if (!st.isFile()) return { error: 'not a regular file', key: file + '|dir' };
    // A bundle is small. A 4 MiB ceiling stops a mis-set path (a disk image, a
    // keychain export) from being read into memory on every first call.
    if (st.size > 4 * 1024 * 1024) return { error: 'larger than the 4 MiB ceiling', key: file + '|big' };
    const key = file + '|' + st.size + '|' + st.mtimeMs;

    let pem;
    try {
        pem = fs.readFileSync(file, 'utf8');
    } catch (e) {
        return { error: 'cannot be read (' + (e.code || 'unknown error') + ')', key };
    }
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
    if (blocks.length === 0) {
        // The common mistake: the KEY pasted into the bundle file.
        const wrong = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pem);
        return {
            error: wrong ? 'holds a ' + String(wrong[1]).trim() + ' block, not a CERTIFICATE block'
                : 'holds no PEM CERTIFICATE block',
            key
        };
    }
    // A block that parses is a certificate; a block that does not is a corrupt
    // paste, and Node would ignore it (silently) rather than refuse.
    for (const block of blocks) {
        try {
            new _crypto.X509Certificate(block);
        } catch (e) {
            return { error: 'holds a CERTIFICATE block that does not parse', key };
        }
    }
    return { pem: blocks.join('\n') + '\n', count: blocks.length, key };
}

// ==================== HTTP AGENTS (Connection Pool) ====================
// The https agent is built LAZILY for one reason: an unusable bundle must
// refuse the request that named it, with a typed code, not crash every module
// that requires this one at load time. The cache key carries the file's size and
// mtime, so repairing or rotating the bundle is picked up without a restart.
let _tlsState = { key: null, agent: null, error: null };

function _httpsAgentFor() {
    const file = _caBundlePath();
    const opts = { keepAlive: true, maxSockets: CONFIG.POOL_SIZE, maxFreeSockets: 2 };
    if (!file) {
        if (_tlsState.key === '') return { agent: _tlsState.agent };
        _tlsState = { key: '', agent: new https.Agent(opts), error: null };
        return { agent: _tlsState.agent };
    }
    const bundle = _readCaBundle(file);
    if (_tlsState.key === bundle.key) return _tlsState.error ? { error: _tlsState.error } : { agent: _tlsState.agent };

    if (bundle.error) {
        const err = _refusal(
            'Network: VANT_CA_BUNDLE cannot be used (' + bundle.error + ' at ' + file
            + ') - refusing HTTPS rather than silently verifying against the system roots alone',
            'NETWORK_TLS_REFUSED',
            { reason: 'ca-bundle', details: { file, problem: bundle.error } });
        _tlsState = { key: bundle.key, agent: null, error: err };
        return { error: err };
    }
    _tlsState = { key: bundle.key, agent: new https.Agent({ ...opts, ca: bundle.pem }), error: null };
    return { agent: _tlsState.agent };
}

/** The trust this process verifies against: the system roots plus, when set, the bundle. */
function tlsPolicy() {
    const file = _caBundlePath();
    const out = {
        verify: true,
        rejectUnauthorized: true,
        caBundle: file || null,
        anchors: 0,
        source: file ? 'VANT_CA_BUNDLE + system roots' : 'system roots',
        problem: null
    };
    if (file) {
        const bundle = _readCaBundle(file);
        if (bundle.error) out.problem = bundle.error;
        else out.anchors = bundle.count;
    }
    return out;
}

const _httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: CONFIG.POOL_SIZE,
    maxFreeSockets: 2
});

// ==================== NETWORK CACHE ====================
const _networkCache = {
    name: 'network',
    get enabled() { _loadNetworkConfig(); return _networkConfigValues.cacheEnabled; },
    ttl: CONFIG.CACHE_TTL
};

// ==================== CIRCUIT BREAKER ====================
// Lazy init CircuitBreaker to avoid circular dependency at module load
let _externalCircuit = null;
function _getExternalCircuit() {
    if (!_externalCircuit) {
        const CircuitBreaker = _getCircuitBreaker();
        _externalCircuit = new CircuitBreaker({
            mode: 'full',
            file: '.circuit-network.json',
            threshold: CONFIG.CIRCUIT_THRESHOLD,
            backoff: { base: CONFIG.DEFAULT_BACKOFF_MS, max: 30000, multiplier: 2 },
            autoRetry: true
        });
    }
    return _externalCircuit;
}

// (round-20) The breaker is keyed by ORIGIN (scheme+host+port), the way
// lib/sync.js keys it by provider: every path on a dead host must trip
// together, while a healthy host keeps its own state. A URL that cannot be
// parsed is refused long before this point; the raw string is only a fallback
// so the state stays inspectable instead of living under `undefined`.
function _circuitKeyFor(url) {
    try {
        return new URL(url).origin;
    } catch (e) {
        return String(url);
    }
}

// (round-20) What may count against the peer's health: a transport failure
// (ECONNREFUSED, reset, deadline) or a 5xx. NOT a wall refusal raised before
// dialling (domain/dns/capability), a body-cap refusal, a redirect loop, or a
// client-side 4xx — the peer either never saw the request or answered it.
const _NON_CIRCUIT_CODES = new Set([
    'NETWORK_BLOCKED', 'NETWORK_BODY_TOO_LARGE', 'NETWORK_BAD_JSON',
    'NETWORK_TOO_MANY_REDIRECTS', 'NETWORK_INVALID_REDIRECT', 'NETWORK_CIRCUIT_OPEN'
]);
function _countsAgainstCircuit(err) {
    if (!err) return false;
    if (err.code && _NON_CIRCUIT_CODES.has(err.code)) return false;
    // (vant#663) a LOCAL bundle problem is this install's fault, not the peer's:
    // counting it against every origin would open every circuit for one bad path.
    if (err.code === 'NETWORK_TLS_REFUSED' && err.reason === 'ca-bundle') return false;
    if (err.code === 'NETWORK_HTTP_ERROR') {
        const status = Number(err.statusCode || err.status);
        return !(Number.isFinite(status) && status > 0 && status < 500);
    }
    return true;
}

// ==================== STATE ====================
let _isOnline = true;
let _lastOnlineCheck = 0;       // wall stamp, reported as lastCheck
let _latencyHistory = [];
let _startTime = _now();        // monotonic origin for uptime

// ==================== CONNECTIVITY ====================
function isOnline() {
    return _isOnline;
}

function setOnline(status) {
    _isOnline = status;
    _lastOnlineCheck = clock.nowWall();
}

// Check network connectivity
async function checkOnline() {
    _emit('network:checking', { timestamp: Date.now() });

    return new Promise((resolve) => {
        const url = CONFIG.ONLINE_CHECK_URL;
        const timeout = CONFIG.ONLINE_CHECK_TIMEOUT;

        // Parse URL to get correct transport
        const parsed = new URL(url);
        const transport = parsed.protocol === 'https:' ? https : http;

        // Request
        const req = transport.get(url, { timeout }, (res) => {
            _isOnline = res.statusCode < 400;
            _lastOnlineCheck = clock.nowWall();

            // EVENT online/offline
            _emit(_isOnline ? 'network:online' : 'network:offline', { timestamp: Date.now() });

            resolve(_isOnline);
        });

        req.on('error', () => {
            _isOnline = false;
            _lastOnlineCheck = clock.nowWall();

            // EVENT offline
            _emit('network:offline', { timestamp: Date.now() });

            resolve(false);
        });

        req.on('timeout', () => {
            req.destroy();
            _isOnline = false;
            _lastOnlineCheck = clock.nowWall();

            // EVENT timeout → offline
            _emit('network:offline', { reason: 'timeout', timestamp: Date.now() });

            resolve(false);
        });
    });
}

// ==================== LATENCY ====================
function getLatency() {
    if (_latencyHistory.length === 0) return 0;
    const sorted = [..._latencyHistory].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function getLatencyStats() {
    if (_latencyHistory.length === 0) return { avg: null, min: null, max: null, samples: 0 };

    const sum = _latencyHistory.reduce((a, b) => a + b, 0);
    return {
        avg: Math.round(sum / _latencyHistory.length),
        min: Math.min(..._latencyHistory),
        max: Math.max(..._latencyHistory),
        samples: _latencyHistory.length
    };
}

// Measure latency to a URL
async function measureLatency(url, sampleSize = CONFIG.LATENCY_SAMPLE_SIZE) {
    const results = [];

    for (let i = 0; i < sampleSize; i++) {
        const start = _now();
        try {
            // cache:false - a cached GET answers in ~0ms, so every sample
            // after the first measured the cache, not the network.
            await fetch(url, { timeout: 10000, cache: false });
            results.push(_now() - start);
        } catch (e) {
            results.push(10000); // Timeout penalty
        }
    }

    const latency = Math.min(...results);
    _latencyHistory.push(latency);
    if (_latencyHistory.length > 100) _latencyHistory.shift();

    return latency;
}

// ==================== TIMING ====================
function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// ==================== THE CLOCK GUARD ON FRESHNESS (vant#637) ==============
// `isExpired()` answers "is this stamp older than its window?", which inverts
// silently when the wall clock moves: a BACKWARD step makes a fresh stamp look
// expired (work refused) and a FORWARD step makes an expired one look fresh
// (a captured response read as current). The guard samples wall against
// monotonic time and refuses while they disagree.
//
// One guard for the module, re-created when the clock SOURCE changes so a test
// that installs `clock.fake()` starts from a fresh baseline.
let _expiryClockGuard = null;
let _expiryClockGuardSource = null;
let _expiryClockRefusals = 0;

// First sight of a wall stamp turns it into a monotonic deadline; later
// checks compare monotonic time so a wall step cannot revive or void it.
const _expiryDeadlines = new Map();
let _expiryDeadlineSource = null;
const MAX_EXPIRY_DEADLINES = 1024;

function _expiryDeadlineFor(timestamp, maxAgeMs) {
    const src = clock.source();
    if (src !== _expiryDeadlineSource) {
        _expiryDeadlines.clear();
        _expiryDeadlineSource = src;
    }
    const key = String(timestamp) + '|' + String(maxAgeMs);
    if (_expiryDeadlines.has(key)) return _expiryDeadlines.get(key);
    const remainingMs = maxAgeMs - (clock.nowWall() - timestamp);
    const deadline = remainingMs >= 0 ? _now() + remainingMs : _now() - 1;
    if (_expiryDeadlines.size >= MAX_EXPIRY_DEADLINES) {
        const oldest = _expiryDeadlines.keys().next().value;
        if (oldest !== undefined) _expiryDeadlines.delete(oldest);
    }
    _expiryDeadlines.set(key, deadline);
    return deadline;
}

function _expiryClockTrust(decision) {
    const clockGuard = require('./clock-guard');
    const src = clock.source();
    if (!_expiryClockGuard || src !== _expiryClockGuardSource) {
        _expiryClockGuard = clockGuard.createGuard();
        _expiryClockGuardSource = src;
    }
    try {
        _expiryClockGuard.assertTrusted(decision);
        return { trusted: true };
    } catch (e) {
        return { trusted: false, code: e.code, message: e.message, details: e.details || {} };
    }
}

function _expiryClockRefusal(decision, verdict) {
    _expiryClockRefusals++;
    const VantError = require('./error').VantError;
    return new VantError(
        verdict.message || ('network: refusing ' + decision + ' - the wall clock moved'),
        { code: verdict.code || 'E_CLOCK_UNTRUSTED', retryable: false, details: verdict.details }
    );
}

/** Test seam: drop the guard so the next decision takes a fresh baseline. */
function _resetNetworkClockGuard() {
    _expiryClockGuard = null;
    _expiryClockGuardSource = null;
    _expiryDeadlines.clear();
    _expiryDeadlineSource = null;
}

/** How many freshness decisions were refused because the clock was untrusted. */
function clockRefusals() {
    return _expiryClockRefusals;
}

function isExpired(timestamp, maxAgeMs) {
    const trust = _expiryClockTrust('a network freshness check');
    if (!trust.trusted) throw _expiryClockRefusal('a network freshness check', trust);
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)
        || typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs)) {
        return clock.nowWall() - timestamp > maxAgeMs;
    }
    const deadline = _expiryDeadlineFor(timestamp, maxAgeMs);
    return _now() > deadline;
}

// ==================== RETRY-AFTER ====================
// (round 123) An outbound 429/503 can name the wait in its Retry-After header.
// The transport carries that wait on the error so a caller does not guess it.
// Same ceiling as errors.MAX_RETRY_AFTER_SECONDS (not exported there): one day.
const MAX_RETRY_AFTER_SECONDS = 86400;

/**
 * Parse a Retry-After header value into whole seconds, or null when it carries
 * no usable wait. Accepts delta-seconds ("7", "1.5") and an HTTP-date; a past
 * date, garbage or a missing header answers null (never an invented wait).
 * @param {*} raw - header value (string, array, or anything else)
 * @param {number} [now] - current epoch ms (injectable for pins)
 * @returns {number|null}
 */
function _parseRetryAfter(raw, now = clock.nowWall()) {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    let seconds = null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const n = Number(text);
        if (Number.isFinite(n) && n >= 1) seconds = Math.ceil(n);
    } else {
        const at = Date.parse(text);
        if (Number.isFinite(at)) {
            const delta = (at - now) / 1000;
            if (delta >= 1) seconds = Math.ceil(delta);
        }
    }
    if (seconds === null || !Number.isFinite(seconds) || seconds < 1) return null;
    return Math.min(MAX_RETRY_AFTER_SECONDS, seconds);
}

// ==================== DEFERRAL ====================
// (round 200) A 403 is not one thing. GitHub answers a SECONDARY rate limit
// with 403 + Retry-After, a PRIMARY limit with 403 + `x-ratelimit-remaining: 0`
// (and a reset epoch), and a plain permission refusal with neither. The first
// two mean "wait and repeat the same write"; the third means "you will never
// be allowed". Classifying by status alone loses that distinction in the
// expensive direction: a deferral becomes a hard failure with no wait attached,
// at the exact moment the correct action is to wait.
const RATE_LIMIT_BODY_RE = /(secondary rate limit|rate limit exceeded|abuse detection|too many requests)/i;
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60;

/**
 * Parse `x-ratelimit-reset` (epoch SECONDS) into whole seconds to wait.
 * A missing, malformed or already-past reset answers null.
 * @param {object} headers - response headers (node lowercases the keys)
 * @param {number} [now] - current epoch ms
 * @returns {number|null}
 */
function _parseRateLimitReset(headers, now = clock.nowWall()) {
    const raw = headers && headers['x-ratelimit-reset'];
    const at = Number(Array.isArray(raw) ? raw[0] : raw);
    if (!Number.isFinite(at) || at <= 0) return null;
    const deltaMs = at * 1000 - now;
    if (deltaMs < 1000) return null;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(deltaMs / 1000));
}

/**
 * Decide whether a non-2xx answer is a DEFERRAL (wait, then the same request
 * can succeed) and how long to wait. Reads the response, never the status
 * alone, so a permission 403 stays permanent.
 * @param {number} statusCode
 * @param {object} headers
 * @param {*} body - response body (string) when one was read
 * @param {number} [now]
 * @returns {{deferred: boolean, seconds: number|null, reason: string|null}}
 */
function _deferralFor(statusCode, headers, body, now = clock.nowWall()) {
    const retryAfter = _parseRetryAfter(headers && headers['retry-after'], now);
    if (statusCode === 429 || statusCode === 503) {
        return { deferred: true, seconds: retryAfter, reason: 'status' };
    }
    if (statusCode !== 403) return { deferred: false, seconds: null, reason: null };
    if (retryAfter !== null) {
        return { deferred: true, seconds: retryAfter, reason: 'retry-after' };
    }
    const remaining = headers && headers['x-ratelimit-remaining'];
    const remainingValue = Array.isArray(remaining) ? remaining[0] : remaining;
    if (String(remainingValue) === '0') {
        const reset = _parseRateLimitReset(headers, now);
        return {
            deferred: true,
            seconds: reset !== null ? reset : DEFAULT_RATE_LIMIT_WAIT_SECONDS,
            reason: 'rate-limit-exhausted'
        };
    }
    if (typeof body === 'string' && RATE_LIMIT_BODY_RE.test(body)) {
        return { deferred: true, seconds: DEFAULT_RATE_LIMIT_WAIT_SECONDS, reason: 'rate-limit-body' };
    }
    return { deferred: false, seconds: null, reason: null };
}

// ==================== RETRY ====================
async function retry(fn, options = {}) {
    const {
        retries = CONFIG.DEFAULT_RETRIES,
        backoff = CONFIG.DEFAULT_BACKOFF_MS,
        maxBackoff = CONFIG.MAX_BACKOFF_MS,
        onRetry = null
    } = options;

    let lastError;
    for (let i = 0; i <= retries; i++) {
        try {
            return await fn();
        } catch (e) {
            lastError = e;
            if (i < retries) {
                // A server-named wait wins over exponential backoff, but the
                // caller's maxBackoff ceiling still bounds the sleep.
                const hint = e && typeof e.retryAfterSeconds === 'number'
                    && Number.isFinite(e.retryAfterSeconds) && e.retryAfterSeconds >= 1
                    ? Math.ceil(e.retryAfterSeconds) * 1000 : null;
                const delay = hint !== null
                    ? Math.min(hint, maxBackoff)
                    : Math.min(backoff * Math.pow(2, i), maxBackoff);
                if (onRetry) onRetry(i, lastError, delay);
                await sleep(delay);
            }
        }
    }
    throw lastError;
}

// Internal redirect-hop counter. A Symbol key, so no caller-built options
// object (the vant_network_fetch MCP verb forwards caller JSON) can preset
// it: a plain `_redirects` field let `_redirects: -100` lift the bound to
// 110 hops.
const REDIRECT_HOPS = Symbol('vant.network.redirectHops');

// ==================== TIMEOUT ====================
function withTimeout(promise, ms = CONFIG.DEFAULT_TIMEOUT_MS) {
    // The deadline timer is cleared once the race settles: left armed it
    // held the event loop open for the full `ms` after a fast promise.
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(_refusal(`Timeout after ${ms}ms`, 'NETWORK_TIMEOUT',
                { retryable: true, details: { ms } })), ms);
        })
    ]).finally(() => clearTimeout(timer));
}
// (round-13) A cache key of `net:<url>` cannot tell two callers apart, so the
// second one was served the first one's credentialed body (a live probe
// showed an ALICE-token response returned to BOB and to an anonymous call).
// Credential-bearing requests never share a cache entry, and a cross-origin
// redirect never forwards a credential-bearing header.
const _CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie|cookie2|x-api-key|api-key|x-authentication|x-auth-token|private-token|x-access-token|x-csrf-token)$/i;
function _hasCredentialHeader(headers) {
    if (!headers || typeof headers !== 'object') return false;
    return Object.keys(headers).some((k) => _CREDENTIAL_HEADER.test(String(k).trim()));
}

// Fetch with circuit breaker, connection pooling, and caching
async function fetch(url, options = {}) {
    const {
        method = 'GET',
        cache: useCache = true,
        circuit: useCircuit = true,
        timeout = CONFIG.DEFAULT_TIMEOUT_MS,
        headers = {},
        skipDomainCheck = false,
        internalPolicy = 'refuse',
        system = false,
        // (2026-12-04 transport truth) The body cap is per call so a caller that
        // KNOWS it is reading a small document can refuse a 2 MB page outright.
        // (round-13) "lower, never raise" was only a comment: the value went
        // straight to the reader, so caller JSON could lift the ceiling to any
        // size. Clamped below.
        maxBodyChars: _maxBodyChars = CONFIG.MAX_BODY_CHARS,
        // Statuses whose BODY a caller wants to read instead of a bare
        // `HTTP <n>` rejection. Default [] keeps the fail-closed posture
        // byte-identical; a caller that speaks a protocol where a non-2xx
        // carries a domain VALUE (gamestruct's 409 refusal / 408 timeout, an
        // API's 4xx error body) opts in per call. The body resolves like a
        // 2xx, so the caller parses it and decides. (lib/adapters/synmergia.js)
        allowStatus = []
    } = options;

    // (vant#664) ONE header grammar at the outbound boundary. Node refuses a
    // CR/LF/NUL in a name or value before the dial, but as a RAW TypeError
    // (ERR_INVALID_CHAR / ERR_INVALID_HTTP_TOKEN) - so a caller could not tell a
    // malformed header from a dead network, and no grammar was written down.
    // Every forwarding path (the relay, the webhook sender, the adapters) rides
    // this function, so the refusal lands here, typed and before any DNS work.
    assertHeaders(headers, 'network.fetch');

    // (round-13) The per-call cap may only LOWER the transport ceiling.
    const _requestedCap = Number(_maxBodyChars);
    const maxBodyChars = Number.isFinite(_requestedCap) && _requestedCap > 0
        ? Math.min(_requestedCap, CONFIG.MAX_BODY_CHARS)
        : CONFIG.MAX_BODY_CHARS;

    // Check sandbox capability gate (if sandbox has canNetwork: false, block).
    //
    // DECISION (round 29): this refusal is INTENTIONAL and stays fail-closed.
    // It is NOT the safe-by-default write-gate class that rounds 10/26-28 moved
    // to gate.js. `canNetwork` is deny-by-default in DEFAULT_CAPABILITIES and
    // documented as such (docs/security/sandbox.md: canNetwork default false,
    // "external API calls"; docs/operations/network.md: "when the sandbox denies
    // canNetwork, per-call fetches are refused"). Outbound network is a
    // privilege, not a convenience: an untouched install must not reach the
    // internet before the domain allowlist or the SSRF wall even runs, and a
    // user-space caller has to be granted first — which is why the capability
    // refusal deliberately precedes the domain and DNS checks. Pinned by
    // tests/audit-round29-netgate.test.js (R29-N1..N3) so a later "fix" cannot
    // flip this into allow-by-default.
    //
    // `system: true` opts SYSTEM-INITIATED requests out of the per-call gate:
    // sync/remote providers authorize at their entry point (explicit config,
    // escrow budget, recursion guard, per-provider circuits + timeout caps),
    // and making the gate unconditional here would silently brick every
    // configured sync install. Agents and user-space fetches MUST NOT pass
    // system; they stay gated as usual.
    const sb = _getSandbox();
    if (!system && sb && typeof sb.can === 'function' && !sb.can('canNetwork')) {
        _emit('network:blocked', { url, reason: 'capability', timestamp: Date.now() });
        return Promise.reject(_refusal('Network: capability not allowed - canNetwork is false',
            'NETWORK_BLOCKED', { reason: 'capability', details: { url } }));
    }

    // Domain whitelist check
    if (!skipDomainCheck && !isDomainAllowed(url, internalPolicy)) {
        _emit('network:blocked', { url, reason: 'domain', timestamp: Date.now() });
        return Promise.reject(_refusal(`Network: domain not allowed - ${url}`,
            'NETWORK_BLOCKED', { reason: 'domain', details: { url } }));
    }

    // DNS rebinding protection - resolve and verify IP before request.
    // An explicitly allowlisted host is a trust decision the operator already
    // made: re-resolving it here would reject the loopback/LAN peers that
    // setAllowedDomains exists to admit (crew-bus and genesis-ring rely on
    // this). Non-allowlisted hosts still get the full SSRF wall.
    if (!skipDomainCheck) {
        const hostname = new URL(url).hostname;
        if (!isWhitelistedHost(hostname)) {
            try {
                const ipCheck = await resolveAndCheckIP(hostname, internalPolicy);
                if (ipCheck && ipCheck.blocked) {
                    _emit('network:blocked', { url, reason: 'dns-rebinding', timestamp: Date.now() });
                    return Promise.reject(_refusal(`Network: DNS rebinding blocked - resolved to internal IP ${ipCheck.ip}`,
                        'NETWORK_BLOCKED', { reason: 'dns-rebinding', details: { url, ip: ipCheck.ip } }));
                }
            } catch (e) {
                // DNS resolution failed - allow, it's not a security issue
            }
        }
    }

    // Check cache for GET requests. A credential-bearing request never reads
    // or writes the shared entry: the key is the URL only, so a second caller
    // would otherwise be served the first caller's authenticated body
    // (round-13: a guest's token response came back to an anonymous caller).
    if (method === 'GET' && _networkCache.enabled && useCache && !_hasCredentialHeader(headers)) {
        const cacheKey = 'net:' + url;
        const cached = cache.get(cacheKey);
        if (cached) {
            _emit('network:cache:hit', { url, timestamp: Date.now() });
            return Promise.resolve(cached);
        }
        _emit('network:cache:miss', { url, timestamp: Date.now() });
    }

    // EVENT: request:start
    _emit('network:request:start', { url, method, timestamp: Date.now() });

    // An allowStatus answer resolves its body like a 2xx, but a 5xx is still
    // a peer failure for the circuit breaker (the same rule
    // _countsAgainstCircuit applies to a thrown NETWORK_HTTP_ERROR: 5xx
    // counts, 4xx does not). Per-call state: concurrent fetches never share it.
    let allowedStatusFailure = false;

    // Build request with connection pool
    const doFetch = () => new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const transport = parsed.protocol === 'https:' ? https : http;
        // (vant#663) A bundle this install cannot use refuses BEFORE the socket,
        // so the peer never sees a request this process could not verify.
        const tls = parsed.protocol === 'https:' ? _httpsAgentFor() : { agent: _httpAgent };
        if (tls.error) {
            reject(tls.error);
            return;
        }
        const agent = tls.agent;

        // (round-20) The lookup guard below is a per-CONNECTION check, but the
        // pool above is per-ORIGIN (keyed by `host:port`, with no notion of the
        // policy that admitted the socket). One `skipDomainCheck` call to a
        // hostname that resolves internally pooled a socket, and the next
        // WALLED call to the same host:port reused it with no lookup and no
        // refusal — the escaped request laundered the guarded one. An unvetted
        // request never shares the vetted pool.
        const connAgent = skipDomainCheck ? false : agent;

        const reqOpts = { method, headers, timeout, agent: connAgent };
        if (!skipDomainCheck && !isWhitelistedHost(parsed.hostname)) reqOpts.lookup = _guardedLookup(internalPolicy);
        const req = transport.request(url, reqOpts, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                // Drain the 3xx body: an unread response pins its pooled
                // keep-alive socket. Resolve Location against the current
                // URL (a relative '/next' is legal and common - the bare
                // string failed the domain check as "domain not allowed"),
                // and bound the hops: a self-redirect recursed forever.
                res.resume();
                const hops = (options[REDIRECT_HOPS] || 0) + 1;
                if (hops > CONFIG.MAX_REDIRECTS) {
                    reject(_refusal(`Network: too many redirects (> ${CONFIG.MAX_REDIRECTS}) - ${url}`,
                        'NETWORK_TOO_MANY_REDIRECTS', { details: { url, hops } }));
                    return;
                }
                let next;
                try {
                    next = new URL(res.headers.location, url).toString();
                } catch (e) {
                    reject(_refusal(`Network: invalid redirect location - ${res.headers.location}`,
                        'NETWORK_INVALID_REDIRECT', { details: { url } }));
                    return;
                }
                const nextUrl = new URL(next);
                // (round-13) A downgrade hop puts the whole request on
                // plaintext, whatever the header list says. Never follow it.
                if (parsed.protocol === 'https:' && nextUrl.protocol !== 'https:') {
                    reject(_refusal(`Network: refusing an ${parsed.protocol} -> ${nextUrl.protocol} redirect - ${url}`,
                        'NETWORK_BLOCKED', { reason: 'tls-downgrade', details: { url, next } }));
                    return;
                }
                // A hop to another origin must not carry this origin's
                // credentials (an open redirect on a trusted host would
                // hand the caller's bearer to whatever host it names). Strip
                // by PATTERN: `x-api-key` / `private-token` are exactly what
                // the connectors and the relay send, and the three-name list
                // left them on the wire.
                let nextHeaders = headers;
                let nextBody = options.body;
                let nextMethod = method;
                if (nextUrl.origin !== parsed.origin) {
                    nextHeaders = {};
                    for (const [k, v] of Object.entries(headers || {})) {
                        if (!_CREDENTIAL_HEADER.test(String(k).trim())) nextHeaders[k] = v;
                    }
                }
                // (round-20) 301/302/303 mean "GET this instead", whatever
                // origin they name. Downgrading only on a CROSS-origin hop
                // replayed the method AND the body to a same-origin Location:
                // a `303` on a create re-executed the create against /b. 307
                // and 308 are the only statuses that preserve method + body.
                if (res.statusCode !== 307 && res.statusCode !== 308
                    && nextMethod !== 'GET' && nextMethod !== 'HEAD') {
                    nextMethod = 'GET';
                    nextBody = undefined;
                }
                // A dropped body must not keep its framing headers: a stale
                // Content-Length on a GET tells the peer to read a body that is
                // not on the wire (and holds the socket until the deadline).
                if (nextBody !== options.body) {
                    nextHeaders = { ...(nextHeaders || {}) };
                    for (const k of Object.keys(nextHeaders)) {
                        if (/^(content-length|transfer-encoding)$/i.test(k.trim())) delete nextHeaders[k];
                    }
                }
                // (vant#662) A PERMISSION FOR ONE URL IS NOT A PERMISSION FOR
                // THE NEXT. `skipDomainCheck` is the caller's trust decision
                // about the URL IT NAMED (the relay's own peer, a loopback
                // fixture). Spreading it into the hop let an open redirect on
                // that peer admit any address the operator never named:
                // measured, a 302 to a second loopback origin was fetched
                // with no domain check and no DNS guard, and its body came
                // back. The hop is a NEW url, so it gets the full wall; an
                // allowlisted target still passes it, so an allowlisted
                // chain keeps working.
                fetch(next, {
                    ...options,
                    skipDomainCheck: false,
                    method: nextMethod,
                    headers: nextHeaders,
                    body: nextBody,
                    [REDIRECT_HOPS]: hops
                }).then(resolve).catch(reject);
                return;
            }

            // Decode through the stream's StringDecoder: `data += chunk` on
            // raw Buffers decoded each chunk alone, so a multi-byte UTF-8
            // character split across two chunks became U+FFFD garbage.
            res.setEncoding('utf8');
            let data = '';
            let oversize = false;
            res.on('data', chunk => {
                if (oversize) return;
                data += chunk;
                // (2026-12-04 transport truth) There was no bound at all: a
                // streaming endpoint could hold the heap. Stop reading, drop the
                // socket and name the refusal, whatever the status was.
                if (data.length > maxBodyChars) {
                    oversize = true;
                    data = '';
                    _emit('network:request:error', { url, method, reason: 'body-too-large', timestamp: Date.now() });
                    reject(_refusal(`Network: response body exceeds ${maxBodyChars} chars - ${url}`,
                        'NETWORK_BODY_TOO_LARGE', { details: { url, maxBodyChars } }));
                    res.destroy();
                }
            });
            res.on('end', () => {
                if (oversize) return;
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    // Cache successful GET responses (never a credentialed one)
                    if (method === 'GET' && _networkCache.enabled && useCache && !_hasCredentialHeader(headers)) {
                        const cacheKey = 'net:' + url;
                        cache.set(cacheKey, data, { ttl: _networkCache.ttl });
                    }

                    // EVENT: request:success
                    _emit('network:request:success', { url, method, status: res.statusCode, timestamp: Date.now() });

                    resolve(data);
                } else if (allowStatus.includes(res.statusCode)) {
                    // A caller opted in to reading this status's body (a
                    // protocol where a non-2xx is a domain value, not a
                    // transport failure). Resolve the body; the caller parses.
                    // A 5xx still counts against the peer's circuit below;
                    // a 4xx is a domain answer and stays a breaker success.
                    if (res.statusCode >= 500) allowedStatusFailure = true;
                    _emit('network:request:success', { url, method, status: res.statusCode, timestamp: Date.now() });

                    resolve(data);
                } else {
                    // EVENT: request:error
                    _emit('network:request:error', { url, method, status: res.statusCode, timestamp: Date.now() });

                    // (2026-12-04 transport truth) The body was READ and then
                    // thrown away, so a 401's {"message":"Bad credentials"}
                    // never reached the caller (it got a bare `HTTP 401` and had
                    // to regex the message for the status). Kept bounded: an
                    // error page is a place a token gets echoed, so the snippet
                    // is capped at 8 KiB and the fields are typed.
                    // (round 123) A 429/503 may name its wait in Retry-After.
                    // (round 200) A 403 that names a rate limit is a deferral
                    // too; the classification reads the response, so a plain
                    // permission 403 stays permanent. Carry the wait only where
                    // it is meaningful and valid.
                    const deferral = _deferralFor(res.statusCode, res.headers, data);
                    const retryAfterSeconds = deferral.seconds;
                    const errDetails = { url, status: res.statusCode, body: data.slice(0, 8 * 1024) };
                    if (retryAfterSeconds !== null) errDetails.retryAfterSeconds = retryAfterSeconds;
                    if (deferral.reason !== null) errDetails.deferral = deferral.reason;
                    const err = _refusal(`HTTP ${res.statusCode}`, 'NETWORK_HTTP_ERROR', {
                        statusCode: res.statusCode,
                        retryable: deferral.deferred || res.statusCode >= 500
                            || res.statusCode === 408 || res.statusCode === 425,
                        details: errDetails
                    });
                    // The typed fact on the error itself, not only in details: a
                    // caller that writes e.message.includes('404') treats ANY
                    // failure whose text contains 404 as "the file is gone".
                    err.status = res.statusCode;
                    err.body = data.slice(0, 8 * 1024);
                    if (retryAfterSeconds !== null) err.retryAfterSeconds = retryAfterSeconds;
                    reject(err);
                }
            });
        });

        // (round-13) `timeout` in reqOpts is the SOCKET idle timer: a peer
        // that drips one byte per interval resets it forever, and `timeout: 0`
        // (a value caller JSON can supply) disabled it outright. Arm a real
        // deadline on the request; destroying with the typed refusal routes
        // through the error handler below, so the caller gets NETWORK_TIMEOUT.
        const _deadlineMs = Number.isFinite(timeout) && timeout > 0 ? timeout : CONFIG.DEFAULT_TIMEOUT_MS;
        const _deadline = setTimeout(() => {
            try {
                req.destroy(_refusal(`Request deadline exceeded after ${_deadlineMs}ms`, 'NETWORK_TIMEOUT',
                    { retryable: true, details: { url, timeout: _deadlineMs } }));
            } catch (e) { /* already settled */ }
        }, _deadlineMs);
        if (typeof _deadline.unref === 'function') _deadline.unref();
        req.on('close', () => clearTimeout(_deadline));

        req.on('error', (err) => {
            // EVENT: request:error
            _emit('network:request:error', { url, method, error: err.message, timestamp: Date.now() });

            // (vant#663) a certificate this install does not trust is a REFUSAL
            // with a code and a remedy, not a raw Node transport error.
            reject(_asTlsRefusal(err) || err);
        });

        req.on('timeout', () => {
            req.destroy();

            // EVENT: request:timeout
            _emit('network:request:timeout', { url, method, timeout, timestamp: Date.now() });

            reject(_refusal('Request timeout', 'NETWORK_TIMEOUT',
                { retryable: true, details: { url, timeout } }));
        });

        if (options.body) req.write(options.body);
        req.end();
    });

    // Use circuit breaker for external calls.
    // (round-20) This called `execute(doFetch)` with no key, and in the
    // breaker's full mode `execute` is just `fn()`: the keyed verdicts
    // (isClosed/recordFailure/recordSuccess) were never consulted, so no fetch
    // ever tripped a breaker and `getCircuitStatus()` answered a phantom
    // `providers[undefined]`. Drive the keyed API the way lib/sync.js does.
    if (useCircuit) {
        const breaker = _getExternalCircuit();
        const circuitKey = _circuitKeyFor(url);
        if (!breaker.isClosed(circuitKey)) {
            _emit('network:blocked', { url, reason: 'circuit-open', timestamp: Date.now() });
            return Promise.reject(_refusal(`Network: circuit open for ${circuitKey} - too many recent failures`,
                'NETWORK_CIRCUIT_OPEN', { retryable: true, details: { url, key: circuitKey } }));
        }
        return doFetch().then(
            (value) => {
                if (allowedStatusFailure) breaker.recordFailure(circuitKey);
                else breaker.recordSuccess(circuitKey);
                return value;
            },
            (err) => {
                if (_countsAgainstCircuit(err)) breaker.recordFailure(circuitKey);
                throw err;
            }
        );
    }

    return doFetch();
}

/**
 * (vant#581) A body that came off the wire is UNTRUSTED CONTENT, and the caller
 * that parses it is the ingest seam. Marking it here is additive: the object's
 * shape, keys and JSON do not change (the marker is a non-enumerable symbol),
 * and only a caller that asks `taint.assertAuthority()` about it is affected.
 * `{ taint: false }` opts out for a caller reading its own control plane.
 */
function _markIngested(data, url, options) {
    if (options && options.taint === false) return data;
    if (!data || typeof data !== 'object') return data;
    return require('./taint').markInPlace(data, { source: require('./taint').fromUrl(url) });
}

function fetchJson(url, options = {}) {
    // (2026-12-04 transport truth) This used to answer the RAW TEXT when the
    // body did not parse, so every caller read properties off a string - a 200
    // HTML error page became `data.ok === undefined`, which reads as "no". The
    // provider transport lost the same fallback this week; a JSON door names the
    // failure instead. No body snippet: an error page can echo a credential.
    return fetch(url, { ...options, headers: { ...options.headers, 'Content-Type': 'application/json' } })
        .then(data => {
            if (typeof data !== 'string') return _markIngested(data, url, options);
            if (data.trim() === '') {
                return Promise.reject(_refusal(`Network: empty body where JSON was expected - ${url}`,
                    'NETWORK_BAD_JSON', { details: { url, bytes: 0, reason: 'empty-body' } }));
            }
            try {
                return _markIngested(JSON.parse(data), url, options);
            } catch (e) {
                return Promise.reject(_refusal(`Network: body is not JSON - ${url}`,
                    'NETWORK_BAD_JSON', { details: { url, bytes: data.length, reason: 'unparseable' } }));
            }
        });
}

// ==================== FRAMEWORK ====================
function getLayerStatus() {
    return {
        name: 'Network',
        type: 'network',
        enabled: true,
        config: {
            allowedDomains: CONFIG.allowedDomains,
            blockExternal: CONFIG.blockExternal
        },
        state: {
            online: _isOnline,
            lastCheck: _lastOnlineCheck,
            latency: getLatency(),
            uptime: _now() - _startTime
        }
    };
}

function isOperationAllowed(op) {
    if (!_isOnline && (op === 'fetch' || op === 'sync')) {
        return { allowed: false, reason: 'offline' };
    }
    return { allowed: true };
}

function getStatus() {
    return {
        online: _isOnline,
        lastCheck: _lastOnlineCheck,
        latency: getLatencyStats(),
        uptime: _now() - _startTime
    };
}

function healthCheck() {
    return { status: _isOnline ? 'ok' : 'degraded', latency: getLatency() };
}

// ==================== CIRCUIT STATUS ====================
// (round-20) With no key, `getStatus()` in full mode answered
// `providers[undefined] || {}` — a verdict about nothing. Answer the whole
// per-origin table instead, so an operator can see WHICH host is open. A key
// still answers that key's own state.
function getCircuitStatus(key) {
    const breaker = _getExternalCircuit();
    if (key) return breaker.getStatus(key);
    const status = breaker.getStatus();
    status.state = breaker.getAllStates().providers || {};
    return status;
}


/**
 * Half-open the breaker for one peer.
 *
 * A caller that already KNOWS this peer and is deliberately probing it again
 * (a session-level reconnect, bounded by its own budget) needs the breaker out
 * of the way: otherwise the transport retries that just fed the failure
 * threshold leave it OPEN, every "retry" is refused locally, and the
 * reconnect budget is unreachable code. This is a reset, not a bypass - the
 * next failure re-opens the breaker for everyone.
 */
function resetCircuit(url) {
    try {
        _getExternalCircuit().reset(_circuitKeyFor(url));
        return true;
    } catch (e) { return false; }
}

function clear() {
    _latencyHistory = [];
    _startTime = _now();
}

// ==================== EXPORTS ====================
module.exports = {
    // Config
    CONFIG,

    // Domain whitelist
    isDomainAllowed,
    isInternalIP,
    isPrivateLanIP,
    setAllowedDomains,
    getAllowedDomains,

    // Connectivity
    isOnline,
    setOnline,
    checkOnline,

    // Latency
    getLatency,
    getLatencyStats,
    measureLatency,

    // Timing
    sleep,
    isExpired,
    // (vant#637) clock-guard seams
    _resetNetworkClockGuard,
    clockRefusals,

    // Retry
    retry,

    // Timeout
    withTimeout,

    // HTTP
    fetch,
    fetchJson,
    // (vant#663) the trust this process verifies against, as data
    tlsPolicy,

    // Framework
    getLayerStatus,
    isOperationAllowed,
    getCircuitStatus,
    resetCircuit,
    getStatus,
    healthCheck,
    clear,

    // Multibrain Stack
    getStackNetworkStatus
};

// ==================== MULTIBRAIN STACK SUPPORT ====================

/**
 * Get network status from all brains in the stack
 * @returns {Object} Combined network info
 */
function getStackNetworkStatus() {
    const brain = require('./brain');
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    for (const brainName of stack) {
        try {
            const status = typeof brain.withActiveBrain === 'function'
                ? brain.withActiveBrain(brainName, () => getStatus())
                : getStatus();
            results.byBrain[brainName] = status;
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}
