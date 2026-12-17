#!/usr/bin/env node
/**
 * (round 119) A VantError'S `statusCode` FIELD AGREES WITH THE STATUS TABLE.
 *
 * Measured before the fix: `new VantError('x', { code: CODES.RATE_LIMIT_EXCEEDED })`
 * had `.statusCode === 500` and `.toJSON().statusCode === 500`, while
 * `httpStatusFor(err) === 429`. The constructor did `options.statusCode || 500`,
 * so every coded error lied in its own field and in `toJSON()`. Consumers that
 * read `e.statusCode` directly (lib/remote.js, lib/connectors/github.js,
 * lib/network.js, logs) got the wrong class.
 *
 * The fix: when no explicit numeric `options.statusCode` is passed, the field
 * is derived from `httpStatusFor(this)` (one table for doors and errors). An
 * explicit number still wins (an upstream HTTP code, s3's 401, the relay
 * gate's 400). `lib/bulkhead.js` `E_SHED` dropped its own explicit 503 so the
 * field, `toJSON()` and `httpStatusFor()` all answer 429.
 *
 * PINS:
 *   V1  a CODES code mapped 429 -> field 429, toJSON 429, matches httpStatusFor
 *   V2  literal codes mapped below 500 -> field matches the table
 *       (ESCROW_LIMIT 429, SECURITY_PATH_ESCAPE 400, STORAGE_NOT_FOUND 404)
 *   V3  an unknown code and a code-less VantError stay 500
 *   V4  a "code-less" VantError: the constructor defaults the code to
 *       CODES.UNKNOWN, so the message rule does not fire and field + table
 *       both answer 500 (the field always follows httpStatusFor)
 *   V5  an explicit numeric statusCode is kept verbatim (400, 503, 200)
 *   V6  E_SHED sheds 429 in the field, toJSON and httpStatusFor (bulkhead)
 *
 * Run: node tests/vant-error-status.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = require(path.join(ROOT, 'lib', 'error'));
const { BulkheadRegistry } = require(path.join(ROOT, 'lib', 'bulkhead'));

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

async function main() {
    console.log('\n\ud83c\udff7  VANT ERROR STATUS FIELD (round 119)\n');

    await test('V1: a CODES code mapped 429 has statusCode 429 in the field and toJSON', () => {
        const err = new errors.VantError('slow down', { code: errors.CODES.RATE_LIMIT_EXCEEDED });
        assert.strictEqual(errors.httpStatusFor(err), 429, 'table changed');
        assert.strictEqual(err.statusCode, 429, 'field is ' + err.statusCode);
        assert.strictEqual(err.toJSON().statusCode, 429, 'toJSON is ' + err.toJSON().statusCode);
    });

    await test('V2: literal codes mapped below 500 answer their table class in the field', () => {
        const rows = [
            ['ESCROW_LIMIT', 429],
            ['SECURITY_PATH_ESCAPE', 400],
            ['E_AGENT_BUDGET', 429],
            ['STORAGE_NOT_FOUND', 404],
            ['CAPABILITY_NOT_ALLOWED', 403]
        ];
        for (const [code, want] of rows) {
            const err = new errors.VantError('pin ' + code, { code });
            assert.strictEqual(errors.httpStatusFor(err), want, code + ' table class changed');
            assert.strictEqual(err.statusCode, want, code + ' field is ' + err.statusCode + ' (want ' + want + ')');
            assert.strictEqual(err.toJSON().statusCode, want, code + ' toJSON is ' + err.toJSON().statusCode);
        }
    });

    await test('V3: an unknown code and a code-less VantError stay 500', () => {
        const unknown = new errors.VantError('unknown', { code: 'E_NOT_A_REAL_CODE_R119' });
        assert.strictEqual(errors.httpStatusFor(unknown), 500, 'unknown code table changed');
        assert.strictEqual(unknown.statusCode, 500, 'unknown code field is ' + unknown.statusCode);
        assert.strictEqual(unknown.toJSON().statusCode, 500, 'unknown code toJSON');

        const plain = new errors.VantError('plain failure');
        assert.strictEqual(plain.code, errors.CODES.UNKNOWN, 'default code changed: ' + plain.code);
        assert.strictEqual(plain.statusCode, 500, 'code-less field is ' + plain.statusCode);
        assert.strictEqual(plain.toJSON().statusCode, 500, 'code-less toJSON');
    });

    await test('V4: a "code-less" VantError gets UNKNOWN and the field follows httpStatusFor (500)', () => {
        // VantError always has a code: options.code absent -> CODES.UNKNOWN.
        // The message rule ("Unauthorized" -> 401) applies only to an error
        // with NO code string (round 115), so it fires for a plain object but
        // not for a VantError. The field agrees with httpStatusFor in both.
        const noCode = new errors.VantError('Unauthorized - valid API key required');
        assert.strictEqual(noCode.code, errors.CODES.UNKNOWN, 'default code changed: ' + noCode.code);
        assert.strictEqual(errors.httpStatusFor(noCode), 500, 'a coded VantError must not take the message rule');
        assert.strictEqual(noCode.statusCode, 500, 'field is ' + noCode.statusCode);
        assert.strictEqual(noCode.toJSON().statusCode, 500, 'toJSON is ' + noCode.toJSON().statusCode);

        assert.strictEqual(errors.httpStatusFor({ message: 'Unauthorized - plain object, no code' }), 401,
            'the message rule for a truly code-less object changed');

        const coded = new errors.VantError('Unauthorized-looking prose', { code: 'E_NOT_A_REAL_CODE_R119' });
        assert.strictEqual(errors.httpStatusFor(coded), 500, 'a code must win over the message text');
        assert.strictEqual(coded.statusCode, 500, 'coded field is ' + coded.statusCode);
    });

    await test('V5: an explicit numeric statusCode is kept verbatim', () => {
        for (const s of [400, 401, 503, 200]) {
            const err = new errors.VantError('pin', { code: errors.CODES.NETWORK_HTTP_ERROR, statusCode: s });
            assert.strictEqual(err.statusCode, s, 'explicit ' + s + ' became ' + err.statusCode);
            assert.strictEqual(err.toJSON().statusCode, s, 'explicit ' + s + ' toJSON');
        }
    });

    await test('V6: an E_SHED bulkhead refusal answers 429 in field, toJSON and the table', async () => {
        const reg = new BulkheadRegistry();
        const b = reg.get('webhooks');
        const blockers = [];
        for (let i = 0; i < b.concurrency + b.queueCap; i++) {
            blockers.push(b.run(() => new Promise((resolve) => setTimeout(resolve, 30))));
        }
        let err = null;
        try {
            await b.run(() => 'never');
        } catch (e) {
            err = e;
        }
        await Promise.all(blockers);
        assert.ok(err, 'the saturated surface did not shed');
        assert.strictEqual(err.code, 'E_SHED', 'shed code changed: ' + err.code);
        assert.strictEqual(errors.httpStatusFor(err), 429, 'E_SHED table class changed');
        assert.strictEqual(err.statusCode, 429, 'shed field is ' + err.statusCode);
        assert.strictEqual(err.toJSON().statusCode, 429, 'shed toJSON is ' + err.toJSON().statusCode);
        assert.strictEqual(errors.retryAfterFor(err), 1, 'E_SHED retry hint changed');
    });

    console.log(`\n=== vant error status field: ${passed} passed, ${failed} failed ===\n`);
    if (failed) {
        console.log('Failures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
