#!/usr/bin/env node
/**
 * Entropy connector pins — the cosmic fetch left lib/encrypt.js.
 *
 * The fetcher used to live inside the crypto module and call the global
 * `fetch` (no SSRF wall, no allowlist, no circuit breaker) behind a knob
 * (`entropy.cosmic`) that was never declared, so the path was dead. These
 * pins hold the new shape: crypto is pure, the fetch is a connector on
 * lib/network, and the knob resolves through the config surface.
 *
 * Run: node tests/entropy-connector.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || (result && result.success)) {
            results.passed++;
            console.log(`  ✓ ${name}`);
        } else {
            results.failed++;
            console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
        }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const _asyncTests = [];
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

console.log('\n🌌 ENTROPY CONNECTOR PINS\n');

// ============================================
// lib/encrypt.js IS PURE CRYPTO AGAIN
// ============================================

test('encrypt: no network surface in the crypto module', () => {
    const src = read('lib/encrypt.js');
    const hits = [];
    if (/require\(['"]\.\/network['"]\)/.test(src)) hits.push("require('./network')");
    if (/https?\.request/.test(src)) hits.push('http(s).request');
    if (/(^|[^.\w])fetch\s*\(/.test(src)) hits.push('bare fetch(');
    if (/cosmic/i.test(src)) hits.push('cosmic reference');
    if (hits.length) return { success: false, error: 'lib/encrypt.js still carries: ' + hits.join(', ') };
    return { success: true };
});

test('encrypt: key() and generateToken() do no I/O', () => {
    const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
    const e = Encrypt.default || Encrypt;
    const realFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = () => { called = true; throw new Error('I/O is not allowed in a crypto primitive'); };
    try {
        e.key(16);
        e.generateToken();
    } finally {
        globalThis.fetch = realFetch;
    }
    return called ? { success: false, error: 'key()/generateToken() reached fetch' } : { success: true };
});

test('encrypt: the hex-width contracts survive the move', () => {
    const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
    const e = Encrypt.default || Encrypt;
    const k8 = e.key(8), k32 = e.key(), tok = e.generateToken();
    if (!/^[0-9a-f]{16}$/.test(k8)) return { success: false, error: 'key(8) is not 16 hex chars: ' + k8 };
    if (!/^[0-9a-f]{64}$/.test(k32)) return { success: false, error: 'key() is not 64 hex chars' };
    if (!/^[0-9a-f]{64}$/.test(tok)) return { success: false, error: 'generateToken() is not 64 hex chars' };
    if (k8 === e.key(8)) return { success: false, error: 'key(8) repeated (no entropy)' };
    return { success: true };
});

// ============================================
// THE CONNECTOR RIDES lib/network WITH A FIXED ALLOWLIST
// ============================================

test('connector: source is walled through lib/network, never the global fetch', () => {
    const src = read('lib/connectors/entropy.js');
    if (!/require\(['"]\.\.\/network['"]\)/.test(src)) return { success: false, error: "no require('../network')" };
    if (!/network\.fetchJson\(/.test(src)) return { success: false, error: 'does not call network.fetchJson' };
    // The module's own `fetch()` method is the connector API; what must not
    // appear is a call to a global/ambient fetcher.
    const code = src.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//')).join('\n');
    if (/globalThis\.fetch|(?<![.\w])fetch\s*\(/.test(code.replace(/async fetch\(/g, ''))) {
        return { success: false, error: 'still calls a bare fetch(' };
    }
    return { success: true };
});

test('connector: refuses a host outside the allowlist', () => {
    const { EntropyConnector } = require(path.join(ROOT, 'lib', 'connectors', 'entropy'));
    const c = new EntropyConnector();
    let threw = false;
    try { c._targetUrl({ url: 'https://evil.example.net/steal', type: 'x' }); } catch (e) { threw = true; }
    return threw ? { success: true } : { success: false, error: 'a non-allowlisted host was accepted' };
});

test('connector: refuses a non-https source', () => {
    const { EntropyConnector } = require(path.join(ROOT, 'lib', 'connectors', 'entropy'));
    const c = new EntropyConnector();
    let threw = false;
    try { c._targetUrl({ url: 'http://services.swpc.noaa.gov/products.json', type: 'x' }); } catch (e) { threw = true; }
    return threw ? { success: true } : { success: false, error: 'plain http was accepted' };
});

test('connector: builds the allowlisted target with the source key', () => {
    const { EntropyConnector } = require(path.join(ROOT, 'lib', 'connectors', 'entropy'));
    const c = new EntropyConnector();
    const nasa = c._targetUrl({ url: 'https://api.nasa.gov/solar/sunspot', type: 'nasa', key: 'DEMO_KEY' });
    if (!nasa.startsWith('https://api.nasa.gov/solar/sunspot?api_key=DEMO_KEY')) {
        return { success: false, error: 'unexpected target: ' + nasa };
    }
    const noaa = c._targetUrl({ url: 'https://services.swpc.noaa.gov/products.json', type: 'noaa' });
    if (noaa !== 'https://services.swpc.noaa.gov/products.json') {
        return { success: false, error: 'unexpected target: ' + noaa };
    }
    return { success: true };
});

asyncTest('connector: a dead network falls back to local bytes, never throws', async () => {
    const network = require(path.join(ROOT, 'lib', 'network'));
    const { EntropyConnector } = require(path.join(ROOT, 'lib', 'connectors', 'entropy'));
    const real = network.fetchJson;
    network.fetchJson = async () => { throw new Error('network down'); };
    try {
        const sample = await new EntropyConnector().fetch();
        if (sample.source !== 'fallback') return { success: false, error: 'source: ' + sample.source };
        if (!/^[0-9a-f]{64}$/.test(String(sample.data))) return { success: false, error: 'fallback data is not 64 hex chars' };
        return { success: true };
    } finally {
        network.fetchJson = real;
    }
});

asyncTest('connector: caches a sample for its ttl (one network call for two fetches)', async () => {
    const network = require(path.join(ROOT, 'lib', 'network'));
    const { EntropyConnector } = require(path.join(ROOT, 'lib', 'connectors', 'entropy'));
    const real = network.fetchJson;
    let calls = 0;
    network.fetchJson = async () => { calls++; return { sunspots: calls }; };
    try {
        const c = new EntropyConnector({ ttl: 60000 });
        const a = await c.fetch();
        const b = await c.fetch();
        if (calls !== 1) return { success: false, error: 'network calls: ' + calls };
        if (a !== b) return { success: false, error: 'cache returned a different sample' };
        if (a.source !== 'noaa') return { success: false, error: 'source: ' + a.source };
        await c.fetch({ refresh: true });
        if (calls !== 2) return { success: false, error: 'refresh did not re-fetch (calls: ' + calls + ')' };
        return { success: true };
    } finally {
        network.fetchJson = real;
    }
});

// ============================================
// THE KNOB IS DECLARED (it never was)
// ============================================

test('config: entropy.cosmic defaults OFF and resolves through the config surface', () => {
    const config = require(path.join(ROOT, 'lib', 'config'));
    if (config.cosmicEntropy() !== 'false') return { success: false, error: 'default: ' + config.cosmicEntropy() };
    // get() resolves through the same getter (mcpRequireKey precedent: the
    // accessor answers 'true'/'false' strings, so the CLI read matches the gate).
    if (String(config.get('entropy.cosmic')) !== 'false') return { success: false, error: 'get() default: ' + config.get('entropy.cosmic') };
    const real = process.env.VANT_ENTROPY_COSMIC;
    try {
        process.env.VANT_ENTROPY_COSMIC = '1';
        if (config.cosmicEntropy() !== 'true') return { success: false, error: "VANT_ENTROPY_COSMIC=1 did not arm it" };
        if (String(config.get('entropy.cosmic')) !== 'true') return { success: false, error: 'get() disagreed with the getter' };
        process.env.VANT_ENTROPY_COSMIC = 'yes';
        if (config.cosmicEntropy() !== 'false') return { success: false, error: 'an unrecognized value armed it' };
    } finally {
        if (real === undefined) delete process.env.VANT_ENTROPY_COSMIC;
        else process.env.VANT_ENTROPY_COSMIC = real;
    }
    return { success: true };
});

test('config: the knob is declared in the env registry (a reader with no declaration is dead)', () => {
    const src = read('lib/config.js');
    if (!/VANT_ENTROPY_COSMIC[^\n]*entropy\.cosmic/.test(src)) {
        return { success: false, error: 'no ENV_REGISTRY row for entropy.cosmic' };
    }
    return { success: true };
});

// ============================================
// CALLERS MOVED
// ============================================

test('callers: nature/habitat reach the connector, not encrypt', () => {
    for (const rel of ['lib/nature.js', 'lib/habitat.js']) {
        const src = read(rel);
        if (/getCosmicEntropy/.test(src)) return { success: false, error: rel + ' still calls encrypt.getCosmicEntropy' };
        if (!/connectors\/entropy/.test(src)) return { success: false, error: rel + ' does not use the connector' };
    }
    return { success: true };
});

test('refusals are typed (no raw throw new Error in the connector)', () => {
    // tests/backbone-wiring.test.js holds the repo-wide gate; this keeps the
    // connector from regressing to a plain Error between sweeps.
    const src = read('lib/connectors/entropy.js');
    if (/throw new Error\(/.test(src)) return { success: false, error: 'raw throw in lib/connectors/entropy.js' };
    if (!/errors\.VantError/.test(src)) return { success: false, error: 'no typed VantError in the connector' };
    return { success: true };
});

// ============================================
// RUN + SUMMARY
// ============================================

(async () => {
    for (const { name, fn } of _asyncTests) {
        try {
            const result = await fn();
            if (result === true || (result && result.success)) {
                results.passed++;
                console.log(`  ✓ ${name}`);
            } else {
                results.failed++;
                console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`);
            }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
