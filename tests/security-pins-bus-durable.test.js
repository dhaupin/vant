#!/usr/bin/env node
/**
 * Security pins for the durable bus subscribers (T1175-VANT-PJAWY).
 *
 * B1  invalid options (null/non-string subscriber, invalid or traversing
 *     stateFile) fail closed at construction with a typed error;
 * B2  attach/ingest reject non-printable or non-string channels and non-function
 *     handlers; a null bus cannot be attached to;
 * B3  hostile channel names such as __proto__ and constructor stay ordinary own
 *     keys in null-prototype maps and never touch Object.prototype;
 * B4  null options still construct a subscriber with safe defaults.
 */

'use strict';

const assert = require('assert');

require('./scratch-brain').scratchBrain(
    'pinbus' + Date.now().toString(36)
);

const { durableSubscriber } = require('../lib/bus-durable');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function stubBus() {
    const listeners = new Map();
    return {
        listeners,
        on(channel, fn) {
            const arr = listeners.get(channel) || [];
            arr.push(fn);
            listeners.set(channel, arr);
        },
        off(channel, fn) {
            const arr = listeners.get(channel) || [];
            const i = arr.indexOf(fn);
            if (i >= 0) arr.splice(i, 1);
        },
        sinkPath() { return null; },
        emit(channel, data) {
            for (const fn of listeners.get(channel) || []) fn(data);
        }
    };
}

(async () => {
    console.log('\nDurable bus subscriber security pins (T1175-VANT-PJAWY)\n');

    await test('B1 invalid options and escaping state paths are refused typed', async () => {
        const badOptions = [
            { subscriber: 42 },
            { subscriber: '' },
            { subscriber: 'ok', moduleName: {} },
            { subscriber: 'ok', stateFile: '../escape.json' },
            { subscriber: 'ok', stateFile: '/tmp/escape.json' },
            { subscriber: '../escape' },
        ];
        for (const opts of badOptions) {
            let err = null;
            try { durableSubscriber(stubBus(), opts); } catch (e) { err = e; }
            assert(err, 'accepted invalid options ' + JSON.stringify(opts));
            assert.ok(err.code === 'E_STATE_PATH' || err.code === 'VAF_INPUT_INVALID', 'unexpected code ' + err.code);
        }
        let nonString = null;
        try { durableSubscriber(stubBus(), { subscriber: 'ok', stateFile: 123 }); } catch (e) { nonString = e; }
        assert(nonString && nonString.code === 'E_STATE_PATH', 'non-string stateFile not refused');
    });

    await test('B2 attach and ingest validate channels, handlers and the bus', async () => {
        const sub = durableSubscriber(stubBus(), { subscriber: 'pin-bus-1', stateFile: 'state/pin-bus-1.json' });
        for (const bad of ['', null, 42, {}, 'bad\u0000name', 'x'.repeat(300)]) {
            assert.throws(() => sub.attach(bad, () => {}), (e) => e && e.code === 'VAF_INPUT_INVALID');
            assert.throws(() => sub.ingest(bad, {}), (e) => e && e.code === 'VAF_INPUT_INVALID');
        }
        assert.throws(() => sub.attach('good', 'not-a-function'), (e) => e && e.code === 'VAF_INPUT_INVALID');
        const noBus = durableSubscriber(null, { subscriber: 'pin-bus-2', stateFile: 'state/pin-bus-2.json' });
        assert.throws(() => noBus.attach('good', () => {}), (e) => e && e.code === 'VAF_INPUT_INVALID');
    });

    await test('B3 hostile channel names stay own keys and cannot pollute prototypes', async () => {
        const bus = stubBus();
        const sub = durableSubscriber(bus, { subscriber: 'pin-bus-3', stateFile: 'state/pin-bus-3.json' });
        let protoCalls = 0;
        let ctorCalls = 0;
        sub.attach('__proto__', () => { protoCalls++; });
        sub.attach('constructor', () => { ctorCalls++; });
        bus.emit('__proto__', { ok: true });
        bus.emit('constructor', { ok: true });
        assert.strictEqual(protoCalls, 1);
        assert.strictEqual(ctorCalls, 1);
        assert.strictEqual({}.polluted, undefined, 'Object.prototype was polluted');
        assert.strictEqual(Object.prototype.polluted, undefined);
        const status = sub.status();
        assert.deepStrictEqual(status.handlers.slice().sort(), ['__proto__', 'constructor']);
        sub.detach('__proto__', () => {});
        const st2 = sub.status();
        assert.deepStrictEqual(st2.handlers, ['__proto__', 'constructor'], 'detach with unknown handler changed handlers');
    });

    await test('B4 null options construct a usable subscriber with defaults', async () => {
        const bus = stubBus();
        const sub = durableSubscriber(bus, null);
        const status = sub.status();
        assert.strictEqual(status.subscriber, 'durable');
        assert.strictEqual(typeof status.watermark, 'number');
        assert.strictEqual(Object.prototype.polluted, undefined);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.log('\n\u2717 suite crashed :: ' + (e && e.stack || e));
    process.exit(1);
});
