/**
 * Entropy source connector (cosmic / solar weather data).
 *
 * This is an outbound SOURCE, not a crypto primitive. It used to live inside
 * lib/encrypt.js and call the global `fetch`: a crypto module carrying an
 * unwalled internet request, behind a knob (`entropy.cosmic`) that was never
 * declared, so the path was dead. The fetch now rides lib/network.fetchJson —
 * domain check, DNS-rebinding guard, external circuit breaker, timeout — with
 * a fixed https host allowlist, and lib/encrypt.js is pure crypto again.
 *
 * Default OFF: callers gate on config.cosmicEntropy() (`entropy.cosmic`).
 *
 * Usage:
 *   const { entropy } = require('./connectors/entropy');
 *   const sample = await entropy.fetch();   // { source, data, timestamp }
 */

'use strict';

const crypto = require('crypto');
const network = require('../network');
const errors = require('../error');

const SOURCES = Object.freeze([
    { url: 'https://services.swpc.noaa.gov/products.json', type: 'noaa' },
    { url: 'https://api.nasa.gov/solar/sunspot', type: 'nasa', key: 'DEMO_KEY' }
]);

const ALLOWED_HOSTS = Object.freeze(['services.swpc.noaa.gov', 'api.nasa.gov']);

const CACHE_TTL_MS = 3600000;

class EntropyConnector {
    constructor(options = {}) {
        this.name = 'entropy';
        this.type = 'entropy';
        this.timeout = Number.isFinite(options.timeout) ? options.timeout : 5000;
        this.ttl = Number.isFinite(options.ttl) ? options.ttl : CACHE_TTL_MS;
        this._cache = null;
        this._cacheExpiry = 0;
    }

    static allowedHosts() {
        return [...ALLOWED_HOSTS];
    }

    _targetUrl(source) {
        const url = new URL(source.url);
        if (url.protocol !== 'https:') {
            throw new errors.VantError(`Entropy: source ${source.type} is not https`, { code: errors.CODES.ENTROPY_INPUT_INVALID });
        }
        if (!ALLOWED_HOSTS.includes(url.hostname)) {
            throw new errors.VantError(`Entropy: source host ${url.hostname} is not allowlisted`, { code: errors.CODES.ENTROPY_INPUT_INVALID });
        }
        if (source.key) url.searchParams.set('api_key', source.key);
        return url.toString();
    }

    async _fetchSource(source) {
        const data = await network.fetchJson(this._targetUrl(source), {
            // Entry-point authorization is the entropy.cosmic knob; the SSRF
            // wall (domain check + DNS-rebinding guard) still runs because
            // skipDomainCheck stays false.
            system: true,
            timeout: this.timeout,
            headers: { accept: 'application/json' }
        });
        return { source: source.type, data, timestamp: Date.now() };
    }

    /**
     * One sample, cached for ttl. Never throws: a failing source falls
     * through to the next, then to local bytes, so a caller always gets one.
     */
    async fetch({ refresh = false } = {}) {
        const now = Date.now();
        if (!refresh && this._cache && now < this._cacheExpiry) return this._cache;

        for (const source of SOURCES) {
            try {
                const sample = await this._fetchSource(source);
                this._cache = sample;
                this._cacheExpiry = now + this.ttl;
                return sample;
            } catch (e) {
                // next source
            }
        }

        const fallback = {
            source: 'fallback',
            data: crypto.randomBytes(32).toString('hex'),
            timestamp: now
        };
        this._cache = fallback;
        this._cacheExpiry = now + this.ttl;
        return fallback;
    }
}

const entropy = new EntropyConnector();

module.exports = { EntropyConnector, entropy, SOURCES, ALLOWED_HOSTS };
