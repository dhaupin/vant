#!/usr/bin/env node
/**
 * Escrow zero-value pins.
 *
 * `defaultBudget: 0` is not "unset" - it is the "only explicitly funded
 * identities may spend" posture that lib/leisure.js's token-play gate relies
 * on. `options.defaultBudget || 1000` (and the per-agent `||` fallback) read 0
 * as absence and handed the identity 1000 units, so the gate that exists to
 * stop an agent running up the operator's bill failed open. The operator knob
 * `VANT_ESCROW_DEFAULT_BUDGET=0` was likewise declared in config and never
 * read by this class.
 */

const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const escrow = require(path.join(ROOT, 'lib', 'escrow'));

const results = { passed: 0, failed: 0 };
const ok = (cond, error) => (cond ? true : { success: false, error });
function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

test('defaultBudget: 0 refuses an unfunded identity (the leisure token-play seam)', () => {
    const verdict = escrow.create({ defaultBudget: 0 }).canSpend('brain:unfunded-' + process.pid, 1);
    return ok(verdict.allowed === false, `granted budget: ${JSON.stringify(verdict)}`);
});

test('a per-agent budget of 0 is a freeze, not an absence', () => {
    const e = escrow.create({ perAgentBudget: { ['frozen-' + process.pid]: 0 } });
    const verdict = e.canSpend('frozen-' + process.pid, 1);
    return ok(verdict.allowed === false, `frozen identity granted: ${JSON.stringify(verdict)}`);
});

test('maxHolds: 0 refuses every hold instead of defaulting to 100', () => {
    const e = escrow.create({ maxHolds: 0 });
    const r = e.hold('h-' + process.pid, {});
    return ok(r.held === false && /max_holds/.test(r.reason || ''), `hold admitted: ${JSON.stringify(r)}`);
});

test('control: the untouched default still grants 1000 units', () => {
    const verdict = escrow.create().canSpend('brain:default-' + process.pid, 1);
    return ok(verdict.allowed === true && verdict.available === 1000, `default changed: ${JSON.stringify(verdict)}`);
});

test('control: an explicitly funded identity spends inside its limit and refuses past it', () => {
    const e = escrow.create({ defaultBudget: 0 });
    e.setBudget('funded-' + process.pid, 5);
    const inside = e.canSpend('funded-' + process.pid, 1);
    const outside = e.canSpend('funded-' + process.pid, 10);
    if (!inside.allowed) return { success: false, error: `funded identity refused: ${JSON.stringify(inside)}` };
    return ok(outside.allowed === false, `over-limit spend allowed: ${JSON.stringify(outside)}`);
});

test('the operator freeze knob VANT_ESCROW_DEFAULT_BUDGET=0 reaches the class', () => {
    const out = execFileSync(process.execPath, ['-e', `
        const e = require(${JSON.stringify(path.join(ROOT, 'lib', 'escrow'))});
        const v = e.create().canSpend('brain:env-freeze', 1);
        process.stdout.write(JSON.stringify({ allowed: v.allowed, available: v.available }));
    `], { timeout: 30000, env: { ...process.env, VANT_ESCROW_DEFAULT_BUDGET: '0' }, encoding: 'utf8' });
    const last = out.trim().split('\n').pop();
    const v = JSON.parse(last);
    return ok(v.allowed === false && v.available === 0, `env freeze ignored: ${last}`);
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
process.exit(results.failed > 0 ? 1 : 0);
