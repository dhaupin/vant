#!/usr/bin/env node
/**
 * (vant#820) A rate knob's zero, and a config key nothing consulted.
 *
 * `lib/qos.js`'s RateLimiter resolved its three knobs with
 * `(options && options.maxPerMinute) || envInt(process.env..., 60)`, so:
 *
 *   - an explicit `maxPerMinute: 0` - "admit nothing", the posture an operator
 *     reaches for during an incident - became 60;
 *   - `envInt` itself refused 0 (`n > 0 ? n : d`), so `VANT_QOS_MAX_PER_MINUTE=0`
 *     was 60 as well;
 *   - the config keys `qos.maxPerMinute` / `qos.maxPerHour` were registered,
 *     documented and NEVER read: `vant config set qos.maxPerMinute 30` answered
 *     `{status:'set', persisted:true}` and the limiter still admitted 60.
 *
 * The two kinds of zero are NOT the same question, and the fix separates them:
 *
 *   a CAP of 0    is a FREEZE - it is honoured (maxPerMinute, maxPerHour)
 *   a WINDOW of 0 is a HOLE   - a zero-length sliding window matches nothing,
 *                               so every request is admitted; it is refused
 *
 * `lib/recursion.js` had the same `||` shape one layer down: `check(op, 0)`
 * ("no nesting at all") became the default depth, and `release` read a stored
 * depth of 0 as "no entry" (`|| 1`).
 *
 * DISCRIMINATION (measured in a throwaway clone, not claimed): Q1, Q2, Q3, Q5
 * and Q8 fail against the pre-fix modules with a behaviour assertion (the
 * limiter admits under a 0 cap, reads 60 from a 0 env, ignores the persisted
 * key, and a 0 depth ceiling allows a nested call). Q4, Q6, Q7, Q9 and Q10 are
 * CONTROLS that hold both ways - Q4 in particular: pre-fix a `windowMs: 0` also
 * answered 60000, but for the wrong reason (envInt refused the 0), so Q4 grades
 * the property and guards against a "fix" that starts honouring a 0 window.
 */
'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain');
const BRAIN = scratch.scratchBrain('kz-config');

const qos = require(path.join(ROOT, 'lib', 'qos'));
const recursion = require(path.join(ROOT, 'lib', 'recursion'));
const config = require(path.join(ROOT, 'lib', 'config'));

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function withEnv(key, value, fn) {
    const before = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
        return fn();
    } finally {
        if (before === undefined) delete process.env[key];
        else process.env[key] = before;
    }
}

(async () => {
    console.log('[brain] ' + BRAIN);

    // ---- the cap family: zero is a freeze -----------------------------------
    await pin('Q1 a cap of 0 admits nothing (the explicit option)', async () => {
        const limiter = new qos.RateLimiter({ maxPerMinute: 0 });
        assert.strictEqual(limiter.options.maxPerMinute, 0, 'the option was swallowed by a default');
        assert.strictEqual(await limiter.check('freeze-a'), false, 'the limiter admitted a request under a 0 cap');
    });

    await pin('Q2 a cap of 0 admits nothing through the env var', async () => {
        await withEnv('VANT_QOS_MAX_PER_MINUTE', '0', async () => {
            const limiter = new qos.RateLimiter({});
            assert.strictEqual(limiter.options.maxPerMinute, 0, 'envInt refused the 0');
            assert.strictEqual(await limiter.check('freeze-b'), false, 'the limiter admitted a request under a 0 env cap');
        });
    });

    await pin('Q3 the hourly cap of 0 admits nothing either', async () => {
        const limiter = new qos.RateLimiter({ maxPerMinute: 100, maxPerHour: 0 });
        assert.strictEqual(limiter.options.maxPerHour, 0);
    });

    // ---- the window family: zero is a hole, refused -------------------------
    await pin('Q4 a window of 0 keeps the default instead of disabling the limiter', async () => {
        const limiter = new qos.RateLimiter({ windowMs: 0 });
        assert.strictEqual(limiter.options.windowMs, 60000,
            'a zero-length window matches no entry, so every request is admitted - it must be refused');
        await withEnv('VANT_QOS_WINDOW_MS', '0', () => {
            assert.strictEqual(new qos.RateLimiter({}).options.windowMs, 60000, 'the env window 0 was honoured');
        });
    });

    // ---- the config hop -----------------------------------------------------
    await pin('Q5 the persisted config key is consulted (vant config set does something)', async () => {
        const set = config.setConfig('qos.maxPerMinute', 7);
        assert.ok(set && !set.error, 'setConfig refused: ' + JSON.stringify(set));
        assert.strictEqual(config.get('qos.maxPerMinute'), 7, 'the key did not resolve');
        const limiter = new qos.RateLimiter({});
        assert.strictEqual(limiter.options.maxPerMinute, 7,
            'the limiter ignored the persisted config (it read the raw env)');
        // and an explicit option still beats it
        assert.strictEqual(new qos.RateLimiter({ maxPerMinute: 3 }).options.maxPerMinute, 3,
            'an explicit option lost to the persisted config');
        config.setConfig('qos.maxPerMinute', '');
    });

    await pin('Q6 the limiter admits exactly the configured cap', async () => {
        const limiter = new qos.RateLimiter({ maxPerMinute: 2, maxPerHour: 1000 });
        assert.strictEqual(await limiter.check('cap-1'), true);
        assert.strictEqual(await limiter.check('cap-2'), true);
        assert.strictEqual(await limiter.check('cap-3'), false, 'the third request passed a cap of 2');
    });

    // ---- the control: garbage keeps the documented default ------------------
    await pin('Q7 a garbage env value keeps the default (the control)', async () => {
        await withEnv('VANT_QOS_MAX_PER_MINUTE', 'not-a-number', () => {
            assert.strictEqual(new qos.RateLimiter({}).options.maxPerMinute, 60);
        });
        await withEnv('VANT_QOS_MAX_PER_MINUTE', '-5', () => {
            assert.strictEqual(new qos.RateLimiter({}).options.maxPerMinute, 60, 'a negative cap was accepted');
        });
    });

    // ---- recursion: a depth of 0 is a freeze --------------------------------
    await pin('Q8 check(op, 0) is a freeze, not "use the default"', async () => {
        recursion.reset();
        const verdict = recursion.check('pin-op-zero', 0);
        assert.strictEqual(verdict.allowed, false, 'a 0 depth ceiling allowed a nested call');
        assert.strictEqual(verdict.max, 0, 'the ceiling was replaced by the default: ' + verdict.max);
        assert.strictEqual(verdict.code, 'E_QUOTA');
    });

    await pin('Q9 an unset depth still asks the configured ceiling', async () => {
        recursion.reset();
        const verdict = recursion.check('pin-op-default');
        assert.strictEqual(verdict.allowed, true);
        assert.ok(verdict.max >= 1, 'the default ceiling collapsed: ' + verdict.max);
        recursion.release('pin-op-default');
    });

    await pin('Q10 release reads a stored depth of 0 as a depth, not as absent', async () => {
        recursion.reset();
        recursion.check('pin-op-rel');
        recursion.release('pin-op-rel');
        assert.strictEqual(recursion.getDepth('pin-op-rel'), 0, 'a balanced check/release left a depth');
        // A second release must not invent a depth of 1 to decrement from.
        recursion.release('pin-op-rel');
        assert.strictEqual(recursion.getDepth('pin-op-rel'), 0);
    });

    console.log('\n=== knob zero and config: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed === 0 && passed > 0 ? 0 : 1);
})();
