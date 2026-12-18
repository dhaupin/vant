#!/usr/bin/env node
/**
 * (round 122) INTEGRATION PINS for the follow-up sweep.
 *
 * PINS:
 *   I1  E_DECRYPT_FAILED is a NAMED 500 fault code in errors.CODES (not the
 *       unknown fallback): httpStatusFor 500, never a 429 rule, in the
 *       generated catalogue as status 500 with no retryAfter.
 *   I2  market_get and market_getTrade missing answers carry NOT_FOUND (404)
 *       and keep their old error text; statusForResult names 404.
 *   I3  returned refusal with data keys and `isError: true` is a refusal
 *       (statusForResult + browser mirror agree); without isError the same
 *       shape stays a degraded success.
 *   I4  the BLOCKED_IP (403) row and the E_DECRYPT_FAILED (500) code are in
 *       the generated catalogue beside the Markdown table.
 *
 * Run: node tests/round122-integration.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r122-integration');

process.env.VANT_GATE_QUIET = '1';

const assert = require('assert');
const { importTypeScript } = require('./import-ts');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { statusForResult } = require(path.join(ROOT, 'lib', 'status-result'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msgText = name + ': ' + ((e && e.message) || e);
        failures.push(msgText);
        console.log('  \u2717 ' + msgText.split('\n')[0]);
    }
}

const call = (name, args) => {
    const tool = mcp.methods.get(name);
    assert.ok(tool && typeof tool.handler === 'function', 'tool missing: ' + name);
    return tool.handler(args || {});
};

function catalogue() {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'errors.json'), 'utf8'));
}

async function main() {
    console.log('\n=== round 122 integration: pins ===\n');

    await test('I1: E_DECRYPT_FAILED is a named 500 fault code, not a 429 rule', () => {
        assert.strictEqual(errors.CODES.E_DECRYPT_FAILED, 'E_DECRYPT_FAILED');
        assert.strictEqual(errors.httpStatusFor({ code: 'E_DECRYPT_FAILED' }), 500);
        assert.strictEqual(errors.retryAfterFor({ code: 'E_DECRYPT_FAILED' }), null);
        const c = catalogue();
        assert.deepStrictEqual(c.codes.E_DECRYPT_FAILED, { status: 500 });
    });

    await test('I2: market_get and market_getTrade misses carry NOT_FOUND (404)', async () => {
        const listing = await call('market_get', { listingId: 'r122-missing-listing' });
        assert.strictEqual(listing.error, 'Listing not found');
        assert.strictEqual(listing.code, 'NOT_FOUND');
        const lv = statusForResult(listing);
        assert.strictEqual(lv.refusal, true);
        assert.strictEqual(lv.code, 'NOT_FOUND');
        assert.strictEqual(lv.status, 404);
        assert.strictEqual(lv.detail, 'Listing not found');

        const trade = await call('market_getTrade', { tradeId: 'r122-missing-trade' });
        assert.strictEqual(trade.error, 'Trade not found');
        assert.strictEqual(trade.code, 'NOT_FOUND');
        const tv = statusForResult(trade);
        assert.strictEqual(tv.refusal, true);
        assert.strictEqual(tv.status, 404);
        assert.strictEqual(tv.detail, 'Trade not found');
    });

    await test('I3: isError:true flags a data-carrying answer as a refusal; without it the answer stays degraded', async () => {
        const flagged = { error: 'not found', tool: 'nope', available: ['a'], isError: true };
        const v = statusForResult(flagged);
        assert.strictEqual(v.refusal, true);
        assert.strictEqual(v.code, null);
        assert.strictEqual(v.status, 500);
        assert.strictEqual(v.detail, 'not found');

        const bare = { error: 'not found', tool: 'nope', available: ['a'] };
        assert.strictEqual(statusForResult(bare).refusal, false);

        const tsPath = path.join(ROOT, 'web', 'dashboard', 'src', 'lib', 'status-result.ts');
        const mirror = await importTypeScript(tsPath);
        for (const shape of [flagged, bare]) {
            const js = statusForResult(shape);
            const ts = mirror.refusalOf(shape);
            assert.strictEqual(ts.refusal, js.refusal, 'mirror refusal for ' + JSON.stringify(shape));
            assert.strictEqual(ts.detail, js.detail, 'mirror detail for ' + JSON.stringify(shape));
        }
    });

    await test('I4: catalogue carries BLOCKED_IP 403 beside E_DECRYPT_FAILED 500', () => {
        const c = catalogue();
        assert.deepStrictEqual(c.codes.BLOCKED_IP, { status: 403 });
        assert.strictEqual(c.codes.E_DECRYPT_FAILED.status, 500);
        assert.ok(!Object.prototype.hasOwnProperty.call(c.codes.BLOCKED_IP, 'retryAfter'));
    });

    console.log(`\n=== round 122 integration: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e && e.stack || e);
    process.exit(1);
});
